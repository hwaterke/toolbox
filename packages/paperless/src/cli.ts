import {parseArgs} from 'node:util'
import {PaperlessClient} from '@hwaterke/paperless-client'
import {z} from 'zod'
import {
  apiPath,
  call,
  describePath,
  listPaths,
  loadSchema,
  method,
  readBody,
} from './api.ts'
import {apply, batches, Plan, undo, type Store} from './batch.ts'
import {
  defaultCacheDir,
  defaultConfigFile,
  defaultStateDir,
  loadConfig,
  readToken,
  type Config,
} from './config.ts'
import {download, search, show, upload} from './documents.ts'
import {COMMAND_HELP, OVERVIEW} from './help.ts'
import {loadTaxonomy, summarize} from './taxonomy.ts'

/** What `main` reaches the outside world through; tests replace it. */
export interface Context {
  configFile: string
  stateDir: string
  cacheDir: string
  token: (config: Config) => Promise<string>
  fetch?: typeof fetch
  now: () => Date
  out: (text: string) => void
  err: (text: string) => void
}

export function defaultContext(): Context {
  return {
    configFile: process.env['PAPERLESS_CONFIG'] || defaultConfigFile(),
    stateDir: defaultStateDir(),
    cacheDir: defaultCacheDir(),
    token: (config) => readToken(config.keychain),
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
    if (result !== undefined) {
      context.out(
        typeof result === 'string'
          ? `${result}\n`
          : `${JSON.stringify(result, null, 2)}\n`
      )
    }
    // apply and undo print their report even when a write failed.
    const ok = (result as {ok?: unknown} | undefined)?.ok
    return ok === false ? 1 : 0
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
  const client = new PaperlessClient({
    url: config.url,
    token: await context.token(config),
    credential: `the Keychain token (${config.keychain.service}/${config.keychain.account})`,
    credentialFix: `make a new token in Paperless, under My Profile > API Auth Token, and store it with: security add-generic-password -U -a ${config.keychain.account} -s ${config.keychain.service} -w`,
    urlKey: `url in ${context.configFile}`,
    ...(context.fetch === undefined ? {} : {fetch: context.fetch}),
  })
  const store: Store = {dir: context.stateDir, now: context.now}

  switch (command) {
    case 'taxonomy': {
      parseArgs({args, options: {}})
      return summarize(await loadTaxonomy(client))
    }
    case 'search': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {
          filter: {type: 'string', multiple: true},
          sort: {type: 'string'},
          limit: {type: 'string'},
          page: {type: 'string'},
        },
      })
      return search(client, await loadTaxonomy(client), {
        ...(positionals.length > 0 ? {query: positionals.join(' ')} : {}),
        filters: values.filter ?? [],
        ...(values.sort === undefined ? {} : {sort: values.sort}),
        limit: count(values.limit, 25, '--limit'),
        page: count(values.page, 1, '--page'),
      })
    }
    case 'doc': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {
          content: {type: 'boolean'},
          'max-chars': {type: 'string'},
          offset: {type: 'string'},
          notes: {type: 'boolean'},
        },
      })
      return show(client, await loadTaxonomy(client), documentId(positionals), {
        content: values.content === true,
        maxChars: count(values['max-chars'], 8000, '--max-chars'),
        offset: count(values.offset, 0, '--offset', 0),
        notes: values.notes === true,
      })
    }
    case 'download': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {
          output: {type: 'string', short: 'o'},
          original: {type: 'boolean'},
          force: {type: 'boolean'},
        },
      })
      if (values.output === undefined) {
        throw new Error(
          'usage: paperless download <id> -o <file> [--original] [--force]'
        )
      }
      return download(client, documentId(positionals), values.output, {
        original: values.original === true,
        force: values.force === true,
      })
    }
    case 'upload': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {
          title: {type: 'string'},
          created: {type: 'string'},
          correspondent: {type: 'string'},
          type: {type: 'string'},
          'storage-path': {type: 'string'},
          tag: {type: 'string', multiple: true},
          field: {type: 'string', multiple: true},
        },
      })
      const [file] = positionals
      if (file === undefined || positionals.length > 1) {
        throw new Error(
          'usage: paperless upload <file> [--title …] [--tag …] …'
        )
      }
      return upload(client, await loadTaxonomy(client), file, {
        ...(values.title === undefined ? {} : {title: values.title}),
        ...(values.created === undefined ? {} : {created: values.created}),
        ...(values.correspondent === undefined
          ? {}
          : {correspondent: values.correspondent}),
        ...(values.type === undefined ? {} : {documentType: values.type}),
        ...(values['storage-path'] === undefined
          ? {}
          : {storagePath: values['storage-path']}),
        ...(values.tag === undefined ? {} : {tags: values.tag}),
        fields: values.field ?? [],
        reserved: config.protect.map((rule) => rule.when),
        ...(config.owner === undefined
          ? {}
          : {owner: await userId(client, config.owner)}),
      })
    }
    case 'apply': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {'dry-run': {type: 'boolean'}},
      })
      const [file] = positionals
      if (file === undefined || positionals.length > 1) {
        throw new Error('usage: paperless apply <plan.json> [--dry-run]')
      }
      const parsed = Plan.safeParse(JSON.parse(await readBody(file)))
      if (!parsed.success) {
        throw new Error(
          `${file} is no valid plan:\n${parsed.error.issues
            .map(
              (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`
            )
            .join('\n')}`
        )
      }
      return apply(
        client,
        await loadTaxonomy(client),
        config,
        store,
        parsed.data,
        {
          dryRun: values['dry-run'] === true,
        }
      )
    }
    case 'undo': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {force: {type: 'boolean'}},
      })
      const [id] = positionals
      if (id === undefined || positionals.length > 1) {
        throw new Error('usage: paperless undo <batch-id> [--force]')
      }
      return undo(client, await loadTaxonomy(client), config, store, id, {
        force: values.force === true,
      })
    }
    case 'batches': {
      const {values} = parseArgs({args, options: {limit: {type: 'string'}}})
      return batches(store, count(values.limit, 20, '--limit'))
    }
    case 'api': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {
          json: {type: 'string'},
          'json-file': {type: 'string'},
          all: {type: 'boolean'},
          'with-content': {type: 'boolean'},
        },
      })
      const [verb, path] = positionals
      if (verb === undefined || path === undefined || positionals.length > 2) {
        throw new Error(
          'usage: paperless api <METHOD> <path> [--json <body> | --json-file <file|->] [--all]'
        )
      }
      if (values.json !== undefined && values['json-file'] !== undefined) {
        throw new Error('give --json or --json-file, not both')
      }
      const json =
        values['json-file'] === undefined
          ? values.json
          : await readBody(values['json-file'])
      const answer = await call(client, method(verb), path, {
        ...(json === undefined ? {} : {json}),
        all: values.all === true,
        content: values['with-content'] === true,
      })
      return answer ?? `${method(verb)} ${apiPath(path).split('?')[0]}: done`
    }
    case 'schema': {
      const {values, positionals} = parseArgs({
        args,
        allowPositionals: true,
        options: {
          list: {type: 'boolean'},
          method: {type: 'string'},
          refresh: {type: 'boolean'},
        },
      })
      const schema = await loadSchema(
        client,
        context.cacheDir,
        values.refresh === true
      )
      const [path] = positionals
      if (values.list === true || path === undefined) {
        return listPaths(schema, path).join('\n')
      }
      return describePath(
        schema,
        path,
        values.method === undefined ? undefined : method(values.method)
      )
    }
    default:
      throw new Error(OVERVIEW)
  }
}

/** The id of a Paperless user, by user name. */
async function userId(client: PaperlessClient, name: string): Promise<number> {
  const users = await client.all(
    'users',
    z.object({id: z.number().int(), username: z.string()}),
    {username__iexact: name}
  )
  const [user] = users
  if (user === undefined) {
    throw new Error(
      `paperless has no user ${JSON.stringify(name)}; fix owner in the config`
    )
  }
  return user.id
}

function documentId(positionals: string[]): number {
  const [id] = positionals
  if (id === undefined || positionals.length > 1 || !/^\d+$/.test(id)) {
    throw new Error('give one document id, a number')
  }
  return Number(id)
}

function count(
  text: string | undefined,
  fallback: number,
  flag: string,
  min = 1
): number {
  if (text === undefined) return fallback
  if (!/^\d+$/.test(text) || Number(text) < min) {
    throw new Error(`${flag} takes a whole number of at least ${min}`)
  }
  return Number(text)
}

/**
 * The help text that `paperless --help`, `paperless help [command]` or
 * `paperless <command> --help` asks for, or undefined when none is asked for.
 */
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
