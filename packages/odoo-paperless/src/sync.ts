import {createHash} from 'node:crypto'
import {normalizeVat, type Config} from './config.ts'
import {moveFiles, type MoveFiles} from './files.ts'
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

export interface SyncOptions {
  since?: string
  dryRun: boolean
}

export interface Output {
  out: (line: string) => void
  err: (line: string) => void
}

/**
 * `odoo-paperless sync`: plans every posted move and prints one line each.
 * Returns the exit code: 1 when any move failed. Only `dryRun` exists yet;
 * it reads Odoo and Paperless and writes nothing.
 */
export async function sync(
  odoo: Odoo,
  paperless: Paperless,
  config: Config,
  configFile: string,
  options: SyncOptions,
  output: Output
): Promise<number> {
  if (!options.dryRun) {
    throw new Error(
      'odoo-paperless sync can only plan yet; run it with --dry-run'
    )
  }
  const schema = await paperless.schema(config, configFile)
  const moves = await odoo.moves(options.since)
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
      plan = planMove(move, files, state, schema, config)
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
    const parts: string[] = []
    if (plan.original !== undefined) parts.push(originalPart(plan.original))
    if (plan.eInvoice !== undefined) parts.push(eInvoicePart(plan.eInvoice))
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

function originalPart(plan: OriginalPlan): string {
  if (plan.action === 'upload') return 'upload original'
  return `original ${plan.action} #${plan.document.id}${filled(plan.filled)}`
}

function eInvoicePart(plan: EInvoicePlan): string {
  if (plan.action === 'upload') return 'render and upload e-invoice'
  return `e-invoice #${plan.document.id}${filled(plan.filled)}`
}

function filled(names: string[]): string {
  return names.length === 0 ? '' : ` (fill ${names.join(', ')})`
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
