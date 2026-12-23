import {createHash} from 'node:crypto'
import {z} from 'zod'
import {unreachable} from './http.ts'

/** The `account.move` types in scope: invoices, bills and their credit notes. */
export const MOVE_TYPES = [
  'out_invoice',
  'out_refund',
  'in_invoice',
  'in_refund',
] as const
export type MoveType = (typeof MOVE_TYPES)[number]

/**
 * The only methods this client calls. Both read; Odoo is never written to.
 */
const READ_METHODS = new Set(['search_read', 'read'])

/** Odoo writes `false` for an empty field. */
const maybe = <T extends z.ZodType>(schema: T) =>
  z
    .union([schema, z.literal(false)])
    .transform((value) =>
      value === false ? undefined : (value as z.output<T>)
    )
/** A many2one as Odoo reads it, `[id, display name]`, or `false`. */
const many2one = z.union([
  z.tuple([z.number().int(), z.string()]),
  z.literal(false),
])
const id = many2one.transform((value) =>
  value === false ? undefined : value[0]
)

const MOVE_FIELDS = [
  'id',
  'move_type',
  'name',
  'ref',
  'invoice_date',
  'commercial_partner_id',
  'currency_id',
  'amount_total',
  'invoice_pdf_report_id',
  'message_main_attachment_id',
  'ubl_cii_xml_id',
  'attachment_ids',
] as const

const MoveRecord = z
  .object({
    id: z.number().int(),
    move_type: z.enum(MOVE_TYPES),
    name: z.string(),
    ref: maybe(z.string()),
    invoice_date: z.iso.date(),
    commercial_partner_id: z.tuple([z.number().int(), z.string()]),
    currency_id: z.tuple([z.number().int(), z.string()]),
    amount_total: z.number(),
    invoice_pdf_report_id: id,
    message_main_attachment_id: id,
    ubl_cii_xml_id: id,
    attachment_ids: z.array(z.number().int()),
  })
  .transform((record) => ({
    id: record.id,
    type: record.move_type,
    name: record.name,
    ref: record.ref,
    date: record.invoice_date,
    partner: {
      id: record.commercial_partner_id[0],
      name: record.commercial_partner_id[1],
    },
    currency: record.currency_id[1],
    amountTotal: record.amount_total,
    invoicePdfId: record.invoice_pdf_report_id,
    mainAttachmentId: record.message_main_attachment_id,
    ublId: record.ubl_cii_xml_id,
    attachmentIds: record.attachment_ids,
  }))

/**
 * A posted move. `partner` is the commercial partner, the company that holds
 * the VAT number. `amountTotal` is the unsigned total including VAT, in
 * `currency`. `attachmentIds` lists only the plain attachments (T1).
 */
export type Move = z.output<typeof MoveRecord> & {
  partner: {vat: string | undefined}
}

const PartnerRecord = z.object({
  id: z.number().int(),
  vat: maybe(z.string()),
})

const AttachmentRecord = z
  .object({
    id: z.number().int(),
    name: z.string(),
    mimetype: maybe(z.string()),
  })
  .transform((record) => ({
    id: record.id,
    name: record.name,
    mimetype: record.mimetype ?? '',
  }))
export type Attachment = z.output<typeof AttachmentRecord>

// `raw` is base64 in JSON-2: a bare string up to Odoo 19, the `content` of an
// object since Odoo 20. `datas` is gone on Odoo 19.3. `checksum` is the SHA-1
// of the content.
const AttachmentData = z.object({
  id: z.number().int(),
  raw: maybe(
    z.union([
      z.base64(),
      z.object({content: z.base64()}).transform(({content}) => content),
    ])
  ),
  checksum: maybe(z.string()),
})

const ErrorBody = z.object({message: z.string()})

/**
 * The waits before each new try of a call Odoo's hosting refused with 429. A
 * sync makes several calls per move, enough to reach its limit.
 */
const RETRY_WAITS_MS = [5_000, 10_000, 20_000, 40_000, 60_000]
const MAX_WAIT_MS = 120_000

/**
 * A read-only client for Odoo's JSON-2 API,
 * `POST {url}/json/2/<model>/<method>`.
 */
export class Odoo {
  readonly #url: string
  readonly #apiKey: string
  readonly #fetch: typeof fetch
  readonly #sleep: (ms: number) => Promise<void>

  constructor(options: {
    url: string
    apiKey: string
    fetch?: typeof fetch
    sleep?: (ms: number) => Promise<void>
  }) {
    this.#url = options.url.replace(/\/+$/, '')
    this.#apiKey = options.apiKey
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  /**
   * Every posted invoice, bill and credit note, oldest first; with `since`
   * (`YYYY-MM-DD`), only those dated on or after that day.
   */
  async moves(since?: string): Promise<Move[]> {
    if (since !== undefined && !z.iso.date().safeParse(since).success) {
      throw new Error(`${since} is not a date; write it as YYYY-MM-DD`)
    }
    const domain: unknown[] = [
      ['move_type', 'in', MOVE_TYPES],
      ['state', '=', 'posted'],
    ]
    if (since !== undefined) domain.push(['invoice_date', '>=', since])
    const moves = z.array(MoveRecord).parse(
      await this.#call('account.move', 'search_read', {
        domain,
        fields: MOVE_FIELDS,
        order: 'invoice_date asc, id asc',
      })
    )
    const partnerIds = [...new Set(moves.map((move) => move.partner.id))]
    const vats = new Map(
      partnerIds.length === 0
        ? []
        : z
            .array(PartnerRecord)
            .parse(
              await this.#call('res.partner', 'read', {
                ids: partnerIds,
                fields: ['vat'],
              })
            )
            .map((partner) => [partner.id, partner.vat])
    )
    return moves.map((move) => ({
      ...move,
      partner: {...move.partner, vat: vats.get(move.partner.id)},
    }))
  }

  /**
   * The name and type of each attachment, by id. Reading by id also finds
   * the attachments stored in file fields (T1).
   */
  async attachments(ids: readonly number[]): Promise<Attachment[]> {
    if (ids.length === 0) return []
    const found = z.array(AttachmentRecord).parse(
      await this.#call('ir.attachment', 'read', {
        ids,
        fields: ['name', 'mimetype'],
      })
    )
    const byId = new Map(found.map((attachment) => [attachment.id, attachment]))
    return ids.map((attachmentId) => {
      const attachment = byId.get(attachmentId)
      if (attachment === undefined) {
        throw new Error(`odoo: attachment ${attachmentId} does not exist`)
      }
      return attachment
    })
  }

  /**
   * The bytes of one attachment, exactly as Odoo stores them: checked
   * against the SHA-1 Odoo keeps of them.
   */
  async attachmentBytes(attachmentId: number): Promise<Buffer> {
    const [record] = z.array(AttachmentData).parse(
      await this.#call('ir.attachment', 'read', {
        ids: [attachmentId],
        fields: ['raw', 'checksum'],
      })
    )
    if (record === undefined) {
      throw new Error(`odoo: attachment ${attachmentId} does not exist`)
    }
    const bytes = Buffer.from(record.raw ?? '', 'base64')
    if (
      record.checksum !== undefined &&
      createHash('sha1').update(bytes).digest('hex') !== record.checksum
    ) {
      throw new Error(
        `odoo: attachment ${attachmentId} did not arrive whole: its SHA-1 is not the one Odoo has; run again`
      )
    }
    return bytes
  }

  async #call(
    model: string,
    method: 'search_read' | 'read',
    body: object
  ): Promise<unknown> {
    // Also checked at run time, so no cast can ever reach a write method.
    if (!READ_METHODS.has(method)) {
      throw new Error(`odoo: ${method} is not a read method`)
    }
    const url = `${this.#url}/json/2/${model}/${method}`
    const send = () =>
      this.#fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `bearer ${this.#apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }).catch((error: unknown) => {
        throw unreachable('odoo', this.#url, 'odoo.url', error)
      })
    let response = await send()
    for (const wait of RETRY_WAITS_MS) {
      if (response.status !== 429) break
      // Absent, or a date instead of seconds, leaves the wait as it is.
      const asked = Number(response.headers.get('retry-after')) * 1000 || 0
      await this.#sleep(Math.min(Math.max(wait, asked), MAX_WAIT_MS))
      response = await send()
    }
    if (response.status === 429) {
      throw new Error(
        'odoo: too many requests, also after several waits; run again later, or with --since for fewer moves'
      )
    }
    if (response.status === 401) {
      throw new Error(
        'odoo refused ODOO_API_KEY; make a new key in Odoo, under Preferences > Account Security'
      )
    }
    if (!response.ok) {
      const text = await response.text()
      const parsed = ErrorBody.safeParse(safeJson(text))
      const reason = parsed.success ? parsed.data.message : text.slice(0, 200)
      throw new Error(
        `odoo: ${model}/${method} failed with ${response.status}: ${reason}`
      )
    }
    return response.json()
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
