import {readFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {parseArgs} from 'node:util'
import {call} from './api.ts'
import {loadCatalog, summarize} from './catalog.ts'
import {HomeboxClient} from './client.ts'
import {
  defaultConfigFile,
  defaultStateDir,
  loadConfig,
  problems,
  readKey,
  type Config,
} from './config.ts'
import {COMMAND_HELP, OVERVIEW} from './help.ts'
import {toWebp} from './photo.ts'
import {apply, batches, Plan, undo, type Store} from './plan.ts'
import {find, getThing, remove, resolveId, saveFiles, show} from './things.ts'

/** What `main` reaches the outside world through; tests replace it. */
export interface Context {
  configFile: string
  stateDir: string
  key: (config: Config) => Promise<string>
  convert: (file: string) => Promise<Buffer>
  fetch?: typeof fetch
  now: () => Date
  out: (text: string) => void
  err: (text: string) => void
}

export function defaultContext(): Context {
  return {
    configFile: process.env['HOMEBOX_CONFIG'] || defaultConfigFile(),
    stateDir: defaultStateDir(),
    key: (config) => readKey(config.keychain),
    convert: toWebp,
    now: () => new Date(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  }
}

/** Runs one invocation and returns its exit code. */
export async function main(
  argv: readonly string[],
  context: Context = defaultContext()
): Promise<number> {
  const [command, ...args] = argv
  const help = helpFor(command, args)
  if (help !== undefined) {
    context.out(`${help}\n`)
    return 0
  }
  if (command === undefined || !Object.hasOwn(COMMAND_HELP, command)) {
    context.err(`${OVERVIEW}\n`)
    return 1
  }
  try {
    const result = await run(command, args, context)
    context.out(
      typeof result === 'string'
        ? `${result}\n`
        : `${JSON.stringify(result, null, 2)}\n`
    )
    // apply and undo print their report even when a write failed.
    return (result as {ok?: unknown} | null)?.ok === false ? 1 : 0
  } catch (error) {
    context.err(`${(error as Error).message}\n`)
    return 1
  }
}

async function run(
  command: string,
  args: string[],
  context: Context
): Promise<unknown> {
  const config = await loadConfig(context.configFile)
  const {service, account} = config.keychain
  const client = new HomeboxClient({
    url: config.url,
    key: await context.key(config),
    keyFix: `it may have expired: make a new one in Homebox, under Profile > API Keys, and store it with: security add-generic-password -U -a ${account} -s ${service} -w`,
    ...(context.fetch === undefined ? {} : {fetch: context.fetch}),
  })
  const store: Store = {dir: context.stateDir, now: context.now}

  switch (command) {
    case 'list': {
      parseArgs({args, options: {}})
      return summarize(client, await loadCatalog(client))
    }
    case 'find': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {
          in: {type: 'string'},
          tag: {type: 'string', multiple: true},
          type: {type: 'string'},
          archived: {type: 'boolean'},
          'no-photo': {type: 'boolean'},
          limit: {type: 'string'},
          page: {type: 'string'},
        },
      })
      return find(client, await loadCatalog(client), {
        ...(positionals.length > 0 ? {query: positionals.join(' ')} : {}),
        tags: values.tag ?? [],
        ...(values.type === undefined ? {} : {type: values.type}),
        ...(values.in === undefined ? {} : {in: values.in}),
        archived: values.archived === true,
        withoutPhoto: values['no-photo'] === true,
        limit: count(values.limit, 25, '--limit'),
        page: count(values.page, 1, '--page'),
      })
    }
    case 'show': {
      const {positionals} = parseArgs({args, allowPositionals: true})
      const id = await resolveId(client, only(positionals, 'show <id>'))
      return show(client, await loadCatalog(client), id)
    }
    case 'files': {
      const usage = 'files <id> -o <dir>'
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {output: {type: 'string', short: 'o'}},
      })
      const id = await resolveId(client, only(positionals, usage))
      if (values.output === undefined) {
        throw new Error(`usage: homebox ${usage}`)
      }
      return saveFiles(
        client,
        await getThing(client, id),
        nodePath.resolve(values.output)
      )
    }
    case 'apply': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {'dry-run': {type: 'boolean'}},
      })
      const file = only(positionals, 'apply <plan.json|-> [--dry-run]')
      const parsed = Plan.safeParse(JSON.parse(await readInput(file)))
      if (!parsed.success) {
        throw new Error(`${file} is no valid plan:\n${problems(parsed.error)}`)
      }
      return apply(client, await loadCatalog(client), store, parsed.data, {
        dryRun: values['dry-run'] === true,
        convert: context.convert,
      })
    }
    case 'undo': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {force: {type: 'boolean'}},
      })
      const id = only(positionals, 'undo <batch-id> [--force]')
      return undo(client, await loadCatalog(client), store, id, {
        force: values.force === true,
      })
    }
    case 'batches': {
      const {values} = parseArgs({args, options: {limit: {type: 'string'}}})
      return batches(store, count(values.limit, 20, '--limit'))
    }
    case 'delete': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {photo: {type: 'string'}},
      })
      const id = only(positionals, 'delete <id> [--photo <photo-id>]')
      return remove(
        client,
        await loadCatalog(client),
        await resolveId(client, id),
        {
          ...(values.photo === undefined ? {} : {photo: values.photo}),
          stateDir: context.stateDir,
          now: context.now(),
        }
      )
    }
    case 'api': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {json: {type: 'string'}, 'json-file': {type: 'string'}},
      })
      const [verb, path] = positionals
      if (verb === undefined || path === undefined || positionals.length > 2) {
        throw new Error(
          'usage: homebox api <METHOD> <path> [--json <body> | --json-file <file|->]'
        )
      }
      if (values.json !== undefined && values['json-file'] !== undefined) {
        throw new Error('give --json or --json-file, not both')
      }
      return call(
        client,
        () => loadCatalog(client),
        verb,
        path,
        values['json-file'] === undefined
          ? values.json
          : await readInput(values['json-file'])
      )
    }
    default:
      throw new Error(OVERVIEW)
  }
}

function only(positionals: string[], usage: string): string {
  const [value] = positionals
  if (value === undefined || positionals.length > 1) {
    throw new Error(`usage: homebox ${usage}`)
  }
  return value
}

function count(
  text: string | undefined,
  fallback: number,
  flag: string
): number {
  if (text === undefined) return fallback
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error(`${flag} takes a whole number of at least 1`)
  }
  return Number(text)
}

/** Reads a file, or stdin for `-`. */
async function readInput(file: string): Promise<string> {
  if (file !== '-') return readFile(file, 'utf8')
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** The help that `--help`, `help [command]` or `<command> --help` asks for. */
function helpFor(
  command: string | undefined,
  args: readonly string[]
): string | undefined {
  if (command === '--help' || command === '-h' || command === 'help') {
    const [topic] = args
    return topic !== undefined && Object.hasOwn(COMMAND_HELP, topic)
      ? COMMAND_HELP[topic]
      : OVERVIEW
  }
  if (command === undefined || !Object.hasOwn(COMMAND_HELP, command)) {
    return undefined
  }
  // Arguments after `--` are words, not flags.
  const end = args.indexOf('--')
  const flags = end === -1 ? args : args.slice(0, end)
  return flags.includes('--help') || flags.includes('-h')
    ? COMMAND_HELP[command]
    : undefined
}
