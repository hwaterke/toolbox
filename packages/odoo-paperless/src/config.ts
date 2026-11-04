import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import nodePath from 'node:path'
import {LineCounter, parseDocument} from 'yaml'
import {z} from 'zod'

const name = z.string().trim().min(1)
const url = z
  .url({protocol: /^https?$/})
  .transform((value) => value.replace(/\/+$/, ''))

/**
 * A VAT number as Odoo stores it on a partner, `BE0123456789`: the spaces,
 * dots and dashes people write are dropped, and letters are upper case.
 */
export function normalizeVat(vat: string): string {
  return vat.replace(/[\s.-]/g, '').toUpperCase()
}

/**
 * `config.yaml`. Strict: an unknown key is an error, so a typo is not
 * silently ignored. Every Paperless name is the one shown in its UI.
 */
const Config = z.strictObject({
  odoo: z.strictObject({url}),
  paperless: z.strictObject({url}),
  documentTypes: z.strictObject({
    invoice: name,
    creditNote: name,
    eInvoice: name,
  }),
  customFields: z.strictObject({
    odooId: name,
    amount: name,
    eInvoice: name,
  }),
  tags: z.strictObject({
    company: name,
    peppol: name,
  }),
  storagePaths: z.strictObject({
    purchase: name,
    sales: name,
  }),
  // Empty at first: `sync --dry-run` lists the partners that need a line.
  correspondents: z
    .record(z.string(), name)
    .nullish()
    .transform((map) => map ?? {})
    .transform((map, context) => {
      const byVat = new Map<string, string>()
      for (const [vat, correspondent] of Object.entries(map)) {
        const key = normalizeVat(vat)
        if (!/^[A-Z]{2}(?=[0-9A-Z]*\d)[0-9A-Z]{2,13}$/.test(key)) {
          context.addIssue({
            code: 'custom',
            path: [vat],
            message: 'not a VAT number, like BE0123456789',
          })
        } else if (byVat.has(key)) {
          context.addIssue({
            code: 'custom',
            path: [vat],
            message: `listed twice, as ${key}`,
          })
        }
        byVat.set(key, correspondent)
      }
      return byVat
    }),
})
export type Config = z.output<typeof Config>

/** `$XDG_CONFIG_HOME/odoo-paperless/config.yaml`, or under `~/.config`. */
export function defaultConfigFile(): string {
  const config =
    process.env['XDG_CONFIG_HOME'] ?? nodePath.join(homedir(), '.config')
  return nodePath.join(config, 'odoo-paperless', 'config.yaml')
}

/**
 * Reads and checks the config. Every problem is reported at once, each as
 * `<file>: <key>: <what is wrong>`.
 */
export async function loadConfig(file: string): Promise<Config> {
  const text = await readFile(file, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOENT'
        ? new Error(
            `${file} does not exist; create it (see the odoo-paperless README), or name another with --config`
          )
        : error
    }
  )
  const lineCounter = new LineCounter()
  const doc = parseDocument(text, {lineCounter, prettyErrors: false})
  if (doc.errors.length > 0) {
    throw new Error(
      doc.errors
        .map((error) => {
          const {line} = lineCounter.linePos(error.pos[0])
          return `${file}:${line}: ${error.message}`
        })
        .join('\n')
    )
  }
  const result = Config.safeParse(doc.toJS(), {reportInput: true})
  if (!result.success) {
    throw new Error(
      result.error.issues
        .flatMap(describe)
        .map((problem) => `${file}: ${problem}`)
        .join('\n')
    )
  }
  return result.data
}

/** One line per problem, naming the key. */
function describe(issue: z.core.$ZodIssue): string[] {
  const key = issue.path.join('.')
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map(
      (unknown) => `${[...issue.path, unknown].join('.')}: unknown key`
    )
  }
  if (issue.path.length === 0) return ['must be a map of settings']
  if (issue.input === undefined) return [`${key}: missing`]
  if (issue.input === null) return [`${key}: empty`]
  if (issue.code === 'invalid_format') {
    return [`${key}: ${JSON.stringify(issue.input)} is not an http(s) URL`]
  }
  if (issue.code === 'too_small') return [`${key}: empty`]
  if (issue.code === 'invalid_type') {
    return [
      `${key}: must be a ${issue.expected === 'object' ? 'map' : issue.expected}`,
    ]
  }
  if (issue.code === 'custom') return [`${key}: ${issue.message}`]
  return [`${key}: ${issue.message}`]
}
