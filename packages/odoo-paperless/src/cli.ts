import {parseArgs} from 'node:util'
import {defaultConfigFile, loadConfig} from './config.ts'
import {COMMAND_HELP, OVERVIEW} from './help.ts'
import {render} from './render.ts'
import {loadSecrets} from './secrets.ts'

export const USAGE =
  'usage: odoo-paperless sync|render [args], or odoo-paperless --help'

/** Runs one invocation and returns its exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...args] = argv
  const help = helpFor(command, args)
  if (help !== undefined) {
    process.stdout.write(`${help}\n`)
    return 0
  }
  try {
    switch (command) {
      case 'render': {
        const {values, positionals} = parseArgs({
          args,
          allowPositionals: true,
          options: {
            output: {type: 'string', short: 'o'},
            force: {type: 'boolean'},
          },
        })
        const [input] = positionals
        if (input === undefined || positionals.length > 1) {
          throw new Error(
            'usage: odoo-paperless render <invoice.xml> [-o out.pdf] [--force]'
          )
        }
        const output = await render(input, values.output, values.force === true)
        process.stdout.write(`${output}\n`)
        return 0
      }
      case 'sync': {
        const {values} = parseArgs({
          args,
          options: {
            since: {type: 'string'},
            'dry-run': {type: 'boolean'},
            config: {type: 'string'},
          },
        })
        const configFile = values.config ?? defaultConfigFile()
        await loadConfig(configFile)
        await loadSecrets(configFile, (warning) => {
          process.stderr.write(`${warning}\n`)
        })
        throw new Error('odoo-paperless sync is not written yet')
      }
      default:
        process.stderr.write(`${USAGE}\n`)
        return 1
    }
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    return 1
  }
}

/**
 * The help text that `odoo-paperless --help`, `odoo-paperless help [command]`
 * or `odoo-paperless <command> --help` asks for, or undefined when none is
 * asked for.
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
