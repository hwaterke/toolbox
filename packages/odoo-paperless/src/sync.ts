import {createHash} from 'node:crypto'
import {normalizeVat, type Config} from './config.ts'
import {renderEInvoice} from './e-invoice.ts'
import {moveFiles, type MoveFile, type MoveFiles} from './files.ts'
import type {Move, Odoo} from './odoo.ts'
import type {Paperless, PaperlessDocument, Schema} from './paperless.ts'
import {
  invoiceNumber,
  planMove,
  type EInvoicePlan,
  type OriginalPlan,
  type PaperlessState,
  type Plan,
  type Problem,
} from './plan.ts'
import {parseUbl} from './ubl.ts'

export interface SyncOptions {
  since?: string
  dryRun: boolean
}

export interface Output {
  out: (line: string) => void
  err: (line: string) => void
}

/** Makes the `E-invoice` PDF of a UBL file. */
export type Render = (ubl: MoveFile) => Promise<Buffer>

const renderUbl: Render = (ubl) =>
  renderEInvoice(parseUbl(ubl.bytes.toString('utf8')), ubl.bytes, ubl.name)

/**
 * `odoo-paperless sync`: plans every posted move, carries the plan out
 * unless `dryRun`, and prints one line each. A move that fails is reported
 * and the next one goes on. Returns the exit code: 1 when any move failed.
 * Odoo is only read.
 */
export async function sync(
  odoo: Odoo,
  paperless: Paperless,
  config: Config,
  configFile: string,
  options: SyncOptions,
  output: Output,
  render: Render = renderUbl
): Promise<number> {
  const schema = await paperless.schema(config, configFile)
  const moves = await odoo.moves(options.since)
  const missing = await paperless.missingLinkTargets(
    schema.customFields.eInvoice
  )
  const unmapped = new Map<string, Move['partner']>()
  const candidates = new Map<number, Promise<PaperlessDocument[]>>()
  let failed = false

  for (const move of moves) {
    let plan: Plan
    let files: MoveFiles
    try {
      files = await moveFiles(odoo, move)
      const state = await stateOf(
        move,
        files,
        paperless,
        schema,
        config,
        candidates
      )
      plan = planMove(move, files, {...state, missing}, schema, config)
    } catch (error) {
      failed = true
      output.err(`${label(move)}: failed: ${(error as Error).message}`)
      continue
    }
    if (plan.status === 'failed') {
      failed = true
      for (const problem of plan.problems) {
        if (problem.kind === 'unmapped partner') {
          unmapped.set(problem.vat ?? `${move.partner.id}`, move.partner)
        }
      }
      output.err(
        `${label(move)}: failed: ${plan.problems.map(describe).join('; ')}`
      )
      continue
    }
    if (plan.status === 'skip') {
      output.out(`${label(move)}: skip`)
      continue
    }
    let done: Done = {}
    if (!options.dryRun) {
      try {
        done = await carryOut(move, files, plan, paperless, schema, render)
      } catch (error) {
        failed = true
        output.err(`${label(move)}: failed: ${(error as Error).message}`)
        continue
      } finally {
        // The documents of this correspondent may have changed.
        candidates.clear()
      }
    }
    const parts: string[] = []
    const field = config.customFields.eInvoice
    if (plan.original !== undefined) {
      parts.push(originalPart(plan.original, done.original, field))
    }
    if (plan.eInvoice !== undefined) {
      parts.push(eInvoicePart(plan.eInvoice, done.eInvoice, field))
    }
    if (files.otherPdfs.length > 0) {
      parts.push(`not uploaded: ${files.otherPdfs.join(', ')}`)
    }
    output.out(`${label(move)}: ${parts.join('; ')}`)
  }

  const names = [...schema.correspondents.keys()]
  for (const partner of unmapped.values()) {
    if (partner.vat === undefined) {
      output.err(
        `unmapped partner ${partner.name} has no VAT number in Odoo; add it there`
      )
      continue
    }
    const closest = closestName(partner.name, names)
    output.err(
      `unmapped partner ${partner.name}, ${partner.vat}: add it under correspondents in ${configFile}${closest === undefined ? '' : `; closest correspondent: ${closest}`}`
    )
  }
  return failed ? 1 : 0
}

/** What Paperless holds for one move. Candidates are read once per correspondent. */
async function stateOf(
  move: Move,
  files: MoveFiles,
  paperless: Paperless,
  schema: Schema,
  config: Config,
  cache: Map<number, Promise<PaperlessDocument[]>>
): Promise<PaperlessState> {
  const linked = await paperless.byOdooId(schema.customFields.odooId, move.id)
  const sameChecksum =
    files.original === undefined
      ? []
      : await paperless.byChecksum(
          createHash('sha256').update(files.original.bytes).digest('hex')
        )
  const name =
    move.partner.vat === undefined
      ? undefined
      : config.correspondents.get(normalizeVat(move.partner.vat))
  const correspondent =
    name === undefined ? undefined : schema.correspondents.get(name)
  const hasOriginal = linked.some(
    (document) => document.documentType !== schema.documentTypes.eInvoice
  )
  let candidates: PaperlessDocument[] = []
  if (
    correspondent !== undefined &&
    !hasOriginal &&
    sameChecksum.length === 0
  ) {
    let pending = cache.get(correspondent)
    if (pending === undefined) {
      pending = paperless.candidates({
        correspondent,
        types: [schema.documentTypes.invoice, schema.documentTypes.creditNote],
      })
      cache.set(correspondent, pending)
    }
    candidates = await pending
  }
  return {linked, sameChecksum, candidates}
}

function label(move: Move): string {
  const number = invoiceNumber(move)
  return number === move.name ? move.name : `${move.name} (${number})`
}

/** The ids of the documents a move's plan uploaded. */
interface Done {
  original?: number
  eInvoice?: number
}

/**
 * Carries out one move's plan: the original first, then the `E-invoice`
 * linked to it (T7).
 */
async function carryOut(
  move: Move,
  files: MoveFiles,
  plan: Exclude<Plan, {status: 'failed'}>,
  paperless: Paperless,
  schema: Schema,
  render: Render
): Promise<Done> {
  const done: Done = {}
  let originalId: number | undefined
  const {original, eInvoice} = plan
  if (original?.action === 'upload') {
    if (files.original === undefined) {
      throw new Error('the plan uploads an original the move does not have')
    }
    originalId = await paperless.upload({
      file: {name: files.original.name, bytes: files.original.bytes},
      ...original.metadata,
    })
    done.original = originalId
  } else if (original !== undefined) {
    await paperless.update(original.document, original.changes)
    originalId = original.document.id
  }

  if (eInvoice?.action === 'upload') {
    if (files.ubl === undefined) {
      throw new Error('the plan renders an e-invoice the move has no UBL for')
    }
    const pdf = await render(files.ubl)
    const customFields = new Map(eInvoice.metadata.customFields)
    if (eInvoice.linkToNewOriginal && originalId !== undefined) {
      customFields.set(schema.customFields.eInvoice, [originalId])
    }
    const id = await paperless.upload({
      file: {name: `${files.ubl.name.replace(/\.xml$/i, '')}.pdf`, bytes: pdf},
      ...eInvoice.metadata,
      customFields,
    })
    done.eInvoice = id
    if (originalId !== undefined) {
      await linkBack(paperless, schema, move, originalId, id)
    }
  } else if (eInvoice !== undefined) {
    const customFields = new Map(eInvoice.changes.customFields)
    if (eInvoice.linkToNewOriginal && originalId !== undefined) {
      customFields.set(schema.customFields.eInvoice, [originalId])
    }
    await paperless.update(eInvoice.document, {
      ...eInvoice.changes,
      ...(customFields.size === 0 ? {} : {customFields}),
    })
  }
  return done
}

/**
 * Makes sure the original's `E-invoice` field points to its new companion.
 * Paperless writes the back-link when a field is changed on a document; it
 * may not on an upload, and without it the next sync would not skip.
 */
async function linkBack(
  paperless: Paperless,
  schema: Schema,
  move: Move,
  originalId: number,
  eInvoiceId: number
): Promise<void> {
  const field = schema.customFields.eInvoice
  const original = (
    await paperless.byOdooId(schema.customFields.odooId, move.id)
  ).find((document) => document.id === originalId)
  if (original === undefined) return
  const value = original.customFields.find(
    (instance) => instance.field === field
  )?.value
  if (Array.isArray(value) && value.length > 0) return
  await paperless.update(original, {
    customFields: new Map([[field, [eInvoiceId]]]),
  })
}

function originalPart(
  plan: OriginalPlan,
  id: number | undefined,
  field: string
): string {
  if (plan.action === 'upload') {
    return id === undefined ? 'upload original' : `uploaded original #${id}`
  }
  return `original ${plan.action} #${plan.document.id}${filled(plan.filled)}${stale(plan.stale, field)}`
}

function eInvoicePart(
  plan: EInvoicePlan,
  id: number | undefined,
  field: string
): string {
  if (plan.action === 'upload') {
    return id === undefined
      ? 'render and upload e-invoice'
      : `rendered and uploaded e-invoice #${id}`
  }
  return `e-invoice #${plan.document.id}${filled(plan.filled)}${stale(plan.stale, field)}`
}

function filled(names: string[]): string {
  return names.length === 0 ? '' : ` (fill ${names.join(', ')})`
}

/** `(stale E-invoice link #500)`: a link to a missing document, replaced. */
function stale(ids: number[] | undefined, field: string): string {
  return ids === undefined || ids.length === 0
    ? ''
    : ` (stale ${field} link ${ids.map((id) => `#${id}`).join(', ')})`
}

function describe(problem: Problem): string {
  switch (problem.kind) {
    case 'missing file':
      return 'missing file: the move has no PDF and no UBL in Odoo'
    case 'unmapped partner':
      return `unmapped partner ${problem.partner}${problem.vat === undefined ? '' : `, ${problem.vat}`}`
    case 'ambiguous':
      return `ambiguous: documents ${problem.candidates.join(', ')} could each be the original; set Odoo ID on the right one in Paperless`
    case 'conflict':
      return problem.message
  }
}

/**
 * The correspondent whose name is closest to a partner's: one contained in
 * the other first, then the smallest edit distance, both in lower case.
 */
export function closestName(
  name: string,
  names: readonly string[]
): string | undefined {
  const wanted = name.toLowerCase()
  let best: {name: string; score: number} | undefined
  for (const candidate of names) {
    const lower = candidate.toLowerCase()
    const score =
      wanted.includes(lower) || lower.includes(wanted)
        ? -lower.length
        : distance(wanted, lower) / Math.max(wanted.length, lower.length)
    if (best === undefined || score < best.score)
      best = {name: candidate, score}
  }
  return best?.name
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let previous = Array.from({length: b.length + 1}, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
      )
    }
    previous = current
  }
  return previous[b.length] ?? 0
}
