import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import nodePath from 'node:path'
import {isMap, parseDocument} from 'yaml'

/** The saved defaults for one payee, as written in the file. */
export type Payee = {
  name?: string
  iban?: string
  bic?: string
  amount?: string
  ogm?: string
  text?: string
}

const FIELDS = ['name', 'iban', 'bic', 'amount', 'ogm', 'text'] as const

/** `$XDG_CONFIG_HOME/epc-qr/payees.yaml`, or under `~/.config` without it. */
export function defaultPayeesFile(): string {
  const config =
    process.env['XDG_CONFIG_HOME'] ?? nodePath.join(homedir(), '.config')
  return nodePath.join(config, 'epc-qr', 'payees.yaml')
}

/** Reads every payee, by key. A missing file holds none. */
export async function loadPayees(file: string): Promise<Map<string, Payee>> {
  const text = await readText(file)
  const payees = new Map<string, Payee>()
  if (text === undefined) return payees
  const data: unknown = parseDocument(text).toJS()
  if (data === null || data === undefined) return payees
  if (!isRecord(data)) throw new Error(`${file}: must map keys to payees`)
  for (const [key, value] of Object.entries(data)) {
    payees.set(key, toPayee(`${file}: ${key}`, value))
  }
  return payees
}

/**
 * Writes one payee into the file, keeping the others and any comments. An
 * existing key is replaced only with force.
 */
export async function savePayee(
  file: string,
  key: string,
  payee: Payee,
  force: boolean
): Promise<void> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) {
    throw new Error(
      `payee ${key}: use lower case letters, digits and hyphens only`
    )
  }
  const doc = parseDocument((await readText(file)) ?? '')
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`${file}: must map keys to payees`)
  }
  if (doc.has(key) && !force) {
    throw new Error(`payee ${key} exists; add --force to replace it`)
  }
  doc.set(key, doc.createNode(payee))
  await mkdir(nodePath.dirname(file), {recursive: true})
  await writeFile(file, doc.toString())
}

function toPayee(label: string, value: unknown): Payee {
  if (!isRecord(value)) throw new Error(`${label}: must be a map of fields`)
  const payee: Payee = {}
  for (const [field, raw] of Object.entries(value)) {
    if (!isField(field)) {
      throw new Error(`${label}: unknown field ${field}`)
    }
    // YAML reads `amount: 42.50` as a number.
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new Error(`${label}: ${field} must be text`)
    }
    payee[field] = String(raw)
  }
  if (payee.ogm !== undefined && payee.text !== undefined) {
    throw new Error(`${label}: has ogm and text; keep one`)
  }
  return payee
}

function isField(field: string): field is (typeof FIELDS)[number] {
  return (FIELDS as readonly string[]).includes(field)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
