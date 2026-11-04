import {stat} from 'node:fs/promises'
import nodePath from 'node:path'

export type Secrets = {odooApiKey: string; paperlessToken: string}

const KEYS = {
  odooApiKey: 'ODOO_API_KEY',
  paperlessToken: 'PAPERLESS_TOKEN',
} as const

/**
 * Reads `ODOO_API_KEY` and `PAPERLESS_TOKEN`, from the environment or from
 * the `.env` next to the config file. A variable already in the environment
 * wins over the file, unless it is empty, and the file may be absent when
 * both are set. A file that group or others can read is used, with a
 * warning.
 */
export async function loadSecrets(
  configFile: string,
  warn: (message: string) => void
): Promise<Secrets> {
  const file = nodePath.join(nodePath.dirname(configFile), '.env')
  const mode = await stat(file).then(
    (stats) => stats.mode,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  )
  if (mode !== undefined) {
    if ((mode & 0o077) !== 0) {
      warn(
        `warning: ${file} can be read by group or others; run chmod 600 ${file}`
      )
    }
    // loadEnvFile leaves the variables already set alone, even empty ones;
    // an empty one counts as unset, so the file fills it.
    for (const key of Object.values(KEYS)) {
      if (process.env[key] === '') delete process.env[key]
    }
    process.loadEnvFile(file)
  }
  const missing = Object.values(KEYS).filter((key) => !process.env[key])
  if (missing.length > 0) {
    throw new Error(
      `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set; add ${missing.map((key) => `${key}=…`).join(' and ')} to ${file}`
    )
  }
  return {
    odooApiKey: process.env[KEYS.odooApiKey] ?? '',
    paperlessToken: process.env[KEYS.paperlessToken] ?? '',
  }
}
