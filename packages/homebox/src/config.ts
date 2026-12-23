import {execFile} from 'node:child_process'
import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import nodePath from 'node:path'
import {promisify} from 'node:util'
import {parse} from 'yaml'
import {z} from 'zod'

const name = z.string().trim().min(1)

/** `config.yaml`. Strict: an unknown key is an error, so a typo is not silently ignored. */
const Config = z.strictObject({
  url: z
    .url({protocol: /^https?$/})
    .transform((value) => value.replace(/\/+$/, '')),
  keychain: z
    .strictObject({service: name, account: name})
    .default({service: 'homebox-api', account: 'claude'}),
})
export type Config = z.output<typeof Config>

export function defaultConfigFile(): string {
  const base =
    process.env['XDG_CONFIG_HOME'] || nodePath.join(homedir(), '.config')
  return nodePath.join(base, 'homebox', 'config.yaml')
}

/** Where batches and deleted things are kept. */
export function defaultStateDir(): string {
  const base =
    process.env['XDG_STATE_HOME'] || nodePath.join(homedir(), '.local', 'state')
  return nodePath.join(base, 'homebox')
}

export async function loadConfig(file: string): Promise<Config> {
  const text = await readFile(file, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        throw new Error(
          `${file} does not exist; create it with at least: url: https://homebox.example.org`
        )
      }
      throw error
    }
  )
  const parsed = Config.safeParse(parse(text))
  if (!parsed.success) {
    throw new Error(`${file} is not valid:\n${problems(parsed.error)}`)
  }
  return parsed.data
}

/** The issues of a failed parse, one per line, each with its path. */
export function problems(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n')
}

/** Reads the API key from the macOS Keychain. It is never printed. */
export async function readKey(keychain: Config['keychain']): Promise<string> {
  const {service, account} = keychain
  try {
    const {stdout} = await promisify(execFile)('security', [
      'find-generic-password',
      '-s',
      service,
      '-a',
      account,
      '-w',
    ])
    const key = stdout.trim()
    if (key !== '') return key
  } catch {
    // Reported below, with the fix.
  }
  throw new Error(
    `no Homebox key in the Keychain for service ${service}, account ${account}; add it with: security add-generic-password -a ${account} -s ${service} -w`
  )
}
