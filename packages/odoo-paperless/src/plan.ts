import {normalizeVat, type Config} from './config.ts'
import type {MoveFiles} from './files.ts'
import type {Move} from './odoo.ts'
import type {Changes, PaperlessDocument, Schema} from './paperless.ts'

/** What Paperless holds that concerns one move. */
export interface PaperlessState {
  /** The documents whose `Odoo ID` is this move's id. */
  linked: PaperlessDocument[]
  /** The documents with the SHA-256 of the move's original PDF. */
  sameChecksum: PaperlessDocument[]
  /**
   * The `Invoice` and `Credit note` documents of the move's correspondent,
   * with their OCR text.
   */
  candidates: PaperlessDocument[]
  /**
   * The ids that an `E-invoice` link points to but that are no document,
   * trashed ones included (T13). A link to one counts as no link.
   */
  missing?: ReadonlySet<number>
}

/** The metadata of a document to upload. Its file is added when it is run. */
export interface Metadata {
  title: string
  created: string
  correspondent: number
  documentType: number
  storagePath: number
  tags: number[]
  /** By custom field id. */
  customFields: Map<number, unknown>
}

/** A document in Paperless to change, and the names of what is filled. */
export interface Update {
  document: PaperlessDocument
  changes: Changes
  filled: string[]
  /** The missing documents its `E-invoice` link held, which it replaces. */
  stale?: number[]
}

export type OriginalPlan =
  | ({action: 'linked' | 'checksum match' | 'content match'} & Update)
  | {action: 'upload'; metadata: Metadata}

export type EInvoicePlan =
  | ({
      action: 'present'
      /** Set the `E-invoice` field to the original uploaded just before. */
      linkToNewOriginal?: boolean
    } & Update)
  | {
      action: 'upload'
      metadata: Metadata
      /**
       * Set the `E-invoice` field to the original uploaded just before, whose
       * id is only known then (T7).
       */
      linkToNewOriginal: boolean
    }

export type Problem =
  | {kind: 'unmapped partner'; partner: string; vat: string | undefined}
  | {kind: 'missing file'}
  | {kind: 'ambiguous'; candidates: number[]}
  | {kind: 'conflict'; message: string}

export type Plan =
  | {status: 'failed'; problems: Problem[]}
  | {
      /** `skip` when there is nothing to upload and nothing to change. */
      status: 'skip' | 'act'
      original?: OriginalPlan
      eInvoice?: EInvoicePlan
    }

/**
 * The number printed on the invoice: Odoo's `ref` for a bill, its `name` for
 * a customer invoice.
 */
export function invoiceNumber(move: Move): string {
  const isBill = move.type === 'in_invoice' || move.type === 'in_refund'
  return (isBill ? move.ref : move.name) ?? move.name
}

/**
 * An invoice number as it is compared with OCR text: without spaces, `/`,
 * `-` and `.`, in lower case.
 */
export function normalizeNumber(text: string): string {
  return text.replace(/[\s/.-]/g, '').toLowerCase()
}

/**
 * The value of the `Amount` field: the total including VAT, negative on a
 * credit note, like `EUR-90.75`.
 */
export function amountOf(move: Move): string {
  const credit = move.type === 'out_refund' || move.type === 'in_refund'
  return `${move.currency}${credit ? '-' : ''}${move.amountTotal.toFixed(2)}`
}

/**
 * Decides what sync does for one move. Pure: it reads nothing and writes
 * nothing, and the same input always gives the same plan.
 */
export function planMove(
  move: Move,
  files: MoveFiles,
  state: PaperlessState,
  schema: Schema,
  config: Pick<Config, 'correspondents' | 'customFields'>
): Plan {
  const name =
    move.partner.vat === undefined
      ? undefined
      : config.correspondents.get(normalizeVat(move.partner.vat))
  const correspondent =
    name === undefined ? undefined : schema.correspondents.get(name)
  const problems: Problem[] = []
  if (files.class === 'none') problems.push({kind: 'missing file'})
  if (correspondent === undefined) {
    problems.push({
      kind: 'unmapped partner',
      partner: move.partner.name,
      vat: move.partner.vat,
    })
  }
  if (correspondent === undefined || problems.length > 0) {
    return {status: 'failed', problems}
  }
  const label = labels(schema, config)

  const {customFields: fields, documentTypes: types} = schema
  const eInvoices = state.linked.filter(
    (document) => document.documentType === types.eInvoice
  )
  const originals = state.linked.filter(
    (document) => document.documentType !== types.eInvoice
  )
  for (const [list, what] of [
    [originals, 'originals'],
    [eInvoices, 'e-invoices'],
  ] as const) {
    if (list.length > 1) {
      problems.push({
        kind: 'conflict',
        message: `documents ${ids(list)} are all ${what} of this move; keep one and clear ${config.customFields.odooId} on the others`,
      })
    }
  }
  if (problems.length > 0) return {status: 'failed', problems}

  const isBill = move.type === 'in_invoice' || move.type === 'in_refund'
  const credit = move.type === 'out_refund' || move.type === 'in_refund'
  const number = invoiceNumber(move)
  const amount = amountOf(move)
  const tags = [
    schema.tags.company,
    ...(files.ubl === undefined ? [] : [schema.tags.peppol]),
  ]
  const base = {
    created: move.date,
    correspondent,
    storagePath: isBill
      ? schema.storagePaths.purchase
      : schema.storagePaths.sales,
    tags,
  }
  const existingEInvoice = eInvoices[0]
  const missing = state.missing ?? new Set<number>()

  // The original: already linked, else found, else uploaded.
  let found: Found | undefined
  const linkedOriginal = originals[0]
  if (linkedOriginal !== undefined) {
    found = {action: 'linked', document: linkedOriginal}
  } else {
    const match = findOriginal(move, files, state, schema, number)
    if (match !== undefined && 'problem' in match) {
      return {status: 'failed', problems: [match.problem]}
    }
    found = match
  }

  // What the original must hold; a found one only gets the empty ones filled.
  const wanted = {
    documentType: credit ? types.creditNote : types.invoice,
    ...base,
    customFields: new Map<number, unknown>([
      [fields.odooId, move.id],
      [fields.amount, amount],
      ...(existingEInvoice === undefined
        ? []
        : [[fields.eInvoice, [existingEInvoice.id]] as const]),
    ]),
  }
  let original: OriginalPlan | undefined
  if (found !== undefined) {
    const update = fillEmpty(found.document, wanted, label)
    const link = liveLink(found.document, fields.eInvoice, missing)
    if (link.stale.length > 0) {
      // Paperless refuses a PATCH that sends the missing id back, so the
      // field is replaced: by the E-invoice there is, else emptied until
      // sync links the one it uploads.
      const value =
        link.ids.length > 0
          ? link.ids
          : existingEInvoice === undefined
            ? null
            : [existingEInvoice.id]
      update.changes.customFields = new Map(update.changes.customFields)
      update.changes.customFields.set(fields.eInvoice, value)
      update.stale = link.stale
    }
    original = {action: found.action, ...update}
  } else if (files.original !== undefined) {
    original = {action: 'upload', metadata: {title: number, ...wanted}}
  }
  const hasOriginal = original !== undefined

  // The E-invoice, for every move with a UBL file. The CLI owns it, so its
  // Amount and link are set to what they must be.
  let eInvoice: EInvoicePlan | undefined
  if (files.ubl !== undefined) {
    const originalId = found?.document.id
    if (existingEInvoice !== undefined) {
      const owned = new Map<number, unknown>([
        [fields.amount, hasOriginal ? null : amount],
      ])
      const link = liveLink(existingEInvoice, fields.eInvoice, missing)
      if (originalId !== undefined && link.ids.length === 0) {
        owned.set(fields.eInvoice, [originalId])
      }
      const changes = new Map<number, unknown>()
      const filled: string[] = []
      for (const [field, value] of owned) {
        const current = valueOf(existingEInvoice, field)
        if (sameValue(current, value)) continue
        if (field === fields.eInvoice && link.stale.length === 0) {
          if (!isEmpty(current)) continue
        }
        changes.set(field, value)
        filled.push(value === null ? `${label(field)} cleared` : label(field))
      }
      if (link.stale.length > 0 && !changes.has(fields.eInvoice)) {
        changes.set(fields.eInvoice, link.ids.length > 0 ? link.ids : null)
      }
      eInvoice = {
        action: 'present',
        document: existingEInvoice,
        changes: changes.size === 0 ? {} : {customFields: changes},
        filled,
        ...(link.stale.length > 0 ? {stale: link.stale} : {}),
        ...(original?.action === 'upload' && link.ids.length === 0
          ? {linkToNewOriginal: true}
          : {}),
      }
    } else {
      eInvoice = {
        action: 'upload',
        metadata: {
          title: `${number} (e-invoice)`,
          documentType: types.eInvoice,
          ...base,
          customFields: new Map<number, unknown>([
            [fields.odooId, move.id],
            ...(hasOriginal ? [] : [[fields.amount, amount] as const]),
            ...(originalId === undefined
              ? []
              : [[fields.eInvoice, [originalId]] as const]),
          ]),
        },
        linkToNewOriginal: original?.action === 'upload',
      }
    }
  }

  const idle = (plan: OriginalPlan | EInvoicePlan | undefined) =>
    plan === undefined ||
    ('filled' in plan &&
      plan.filled.length === 0 &&
      (plan.stale ?? []).length === 0)
  return {
    status: idle(original) && idle(eInvoice) ? 'skip' : 'act',
    ...(original === undefined ? {} : {original}),
    ...(eInvoice === undefined ? {} : {eInvoice}),
  }
}

interface Found {
  action: 'linked' | 'checksum match' | 'content match'
  document: PaperlessDocument
}
/** A document found, a reason not to guess one, or none found. */
type Match = Found | {problem: Problem} | undefined

/**
 * An existing document that is this move's original: one with the same
 * checksum, else one of its correspondent that shows its number. Several
 * are narrowed by date, then by amount; more than one left is ambiguous.
 */
function findOriginal(
  move: Move,
  files: MoveFiles,
  state: PaperlessState,
  schema: Schema,
  number: string
): Match {
  const odooId = schema.customFields.odooId
  if (files.original !== undefined && state.sameChecksum.length > 0) {
    const taken = state.sameChecksum.filter(
      (document) => !isEmpty(valueOf(document, odooId))
    )
    if (taken.length > 0) {
      return {
        problem: {
          kind: 'conflict',
          message: `documents ${ids(taken)} have the same file and belong to Odoo moves ${taken.map((document) => String(valueOf(document, odooId))).join(', ')}; check them in Paperless`,
        },
      }
    }
    return pick(narrow(state.sameChecksum, move, schema), 'checksum match')
  }
  const wanted = normalizeNumber(number)
  if (wanted === '') return undefined
  const matches = state.candidates.filter(
    (document) =>
      isEmpty(valueOf(document, odooId)) &&
      document.content !== undefined &&
      normalizeNumber(document.content).includes(wanted)
  )
  if (matches.length === 0) return undefined
  return pick(narrow(matches, move, schema), 'content match')
}

function pick(
  documents: PaperlessDocument[],
  action: 'checksum match' | 'content match'
): Match {
  const [document, ...others] = documents
  if (others.length > 0) {
    return {
      problem: {kind: 'ambiguous', candidates: documents.map((d) => d.id)},
    }
  }
  return document === undefined ? undefined : {action, document}
}

/**
 * Keeps the documents dated on the invoice date, then those whose `Amount`
 * is the move's total, each time only when some are left.
 */
function narrow(
  documents: PaperlessDocument[],
  move: Move,
  schema: Schema
): PaperlessDocument[] {
  const steps: ((document: PaperlessDocument) => boolean)[] = [
    (document) => document.created === move.date,
    (document) => {
      // Compared without its sign: a credit note may have been typed in
      // positive by hand.
      const value = monetary(valueOf(document, schema.customFields.amount))
      return (
        value !== undefined &&
        value.currency === move.currency &&
        Math.round(Math.abs(value.amount) * 100) ===
          Math.round(move.amountTotal * 100)
      )
    },
  ]
  let left = documents
  for (const keep of steps) {
    if (left.length < 2) break
    const kept = left.filter(keep)
    if (kept.length > 0) left = kept
  }
  return left
}

/**
 * The changes that fill a document's empty fields with `wanted`, leaving
 * every field that has a value as it is.
 */
function fillEmpty(
  document: PaperlessDocument,
  wanted: Required<Omit<Changes, 'title' | 'created'>>,
  label: (field: number) => string
): Update {
  const changes: Changes = {}
  const filled: string[] = []
  if (document.documentType === undefined) {
    changes.documentType = wanted.documentType
    filled.push('document type')
  }
  if (document.correspondent === undefined) {
    changes.correspondent = wanted.correspondent
    filled.push('correspondent')
  }
  if (document.storagePath === undefined) {
    changes.storagePath = wanted.storagePath
    filled.push('storage path')
  }
  if (document.tags.length === 0) {
    changes.tags = wanted.tags
    filled.push('tags')
  }
  const customFields = new Map<number, unknown>()
  for (const [field, value] of wanted.customFields) {
    if (!isEmpty(valueOf(document, field))) continue
    customFields.set(field, value)
    filled.push(label(field))
  }
  if (customFields.size > 0) changes.customFields = customFields
  return {document, changes, filled}
}

/**
 * The ids a document-link field holds, split into those of documents that
 * exist and those of missing ones.
 */
function liveLink(
  document: PaperlessDocument,
  field: number,
  missing: ReadonlySet<number>
): {ids: number[]; stale: number[]} {
  const value = valueOf(document, field)
  const all = Array.isArray(value)
    ? value.filter((id): id is number => typeof id === 'number')
    : []
  return {
    ids: all.filter((id) => !missing.has(id)),
    stale: all.filter((id) => missing.has(id)),
  }
}

function valueOf(document: PaperlessDocument, field: number): unknown {
  return document.customFields.find((instance) => instance.field === field)
    ?.value
}

function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  )
}

function sameValue(a: unknown, b: unknown): boolean {
  if (isEmpty(a) && isEmpty(b)) return true
  return JSON.stringify(a) === JSON.stringify(b)
}

/** A custom field id, named as in the config, for the output. */
function labels(
  schema: Schema,
  config: Pick<Config, 'customFields'>
): (field: number) => string {
  const names = new Map<number, string>()
  for (const key of ['odooId', 'amount', 'eInvoice'] as const) {
    names.set(schema.customFields[key], config.customFields[key])
  }
  return (field) => names.get(field) ?? `custom field ${field}`
}

/** A Paperless monetary value, `EUR123.45`, or undefined. */
function monetary(
  value: unknown
): {currency: string; amount: number} | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^([A-Z]{3})(-?\d+(?:\.\d+)?)$/.exec(value)
  return match === null
    ? undefined
    : {currency: match[1] ?? '', amount: Number(match[2])}
}

function ids(documents: PaperlessDocument[]): string {
  return documents.map((document) => document.id).join(', ')
}
