import {execFile} from 'node:child_process'
import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import nodePath from 'node:path'
import {promisify} from 'node:util'
import {parse} from 'yaml'
import {z} from 'zod'

const name = z.string().trim().min(1)

/**
 * `config.yaml`. Strict: an unknown key is an error, so a typo is not
 * silently ignored. Names are the ones shown in the Paperless UI.
 */
const Config = z.strictObject({
  url: z
    .url({protocol: /^https?$/})
    .transform((value) => value.replace(/\/+$/, '')),
  keychain: z
    .strictObject({service: name, account: name})
    .default({service: 'paperless-api', account: 'claude'}),
  // The user that uploads get as owner, in place of the API user, so the
  // archive keeps one owner.
  owner: name.optional(),
  // Custom fields another tool owns: `when` is never written by this CLI, and
  // on a document where `when` has a value, neither is any of `fields`.
  protect: z
    .array(z.strictObject({when: name, fields: z.array(name).min(1)}))
    .default([]),
})
export type Config = z.output<typeof Config>

export function defaultConfigFile(): string {
  const base =
    process.env['XDG_CONFIG_HOME'] || nodePath.join(homedir(), '.config')
  return nodePath.join(base, 'paperless', 'config.yaml')
}

/** Where batches are kept, so that they can be undone. */
export function defaultStateDir(): string {
  const base =
    process.env['XDG_STATE_HOME'] || nodePath.join(homedir(), '.local', 'state')
  return nodePath.join(base, 'paperless')
}

/** Where the API schema is cached. */
export function defaultCacheDir(): string {
  const base =
    process.env['XDG_CACHE_HOME'] || nodePath.join(homedir(), '.cache')
  return nodePath.join(base, 'paperless')
}

export async function loadConfig(file: string): Promise<Config> {
  const text = await readFile(file, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        throw new Error(
          `${file} does not exist; create it with at least: url: https://paperless.example.org`
        )
      }
      throw error
    }
  )
  const parsed = Config.safeParse(parse(text))
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`
    )
    throw new Error(`${file} is not valid:\n${problems.join('\n')}`)
  }
  return parsed.data
}

/** Reads the API token from the macOS Keychain. It is never printed. */
export async function readToken(keychain: Config['keychain']): Promise<string> {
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
    const token = stdout.trim()
    if (token !== '') return token
  } catch {
    // Reported below, with the fix.
  }
  throw new Error(
    `no Paperless token in the Keychain for service ${service}, account ${account}; add it with: security add-generic-password -a ${account} -s ${service} -w`
  )
}
