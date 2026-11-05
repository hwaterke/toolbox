import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {afterAll, beforeAll, expect, test} from 'vitest'
import {loadConfig, type Config} from '../src/config.ts'
import {Odoo} from '../src/odoo.ts'
import {Paperless} from '../src/paperless.ts'
import {closestName, sync, type Render} from '../src/sync.ts'
import {CONFIG} from './utils/config.ts'

// Synthetic hosts, moves, partners and documents (T10).
const ODOO = 'https://odoo.example.com'
const PAPERLESS = 'http://paperless.example.org:8000'
const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex')
const pdf = (text: string) => Buffer.from(`%PDF-1.7 ${text}`)

// Paperless ids, as config.yaml's names resolve in the fake below.
const TYPE = {invoice: 1, creditNote: 2, eInvoice: 3}
const FIELD = {amount: 10, odooId: 11, eInvoice: 12}
const INBOX = 29

const move = (fields: Record<string, unknown>) => ({
  move_type: 'in_invoice',
  ref: false,
  invoice_date: '2026-03-02',
  commercial_partner_id: [11, 'Exemple Fournisseur SRL'],
  currency_id: [1, 'EUR'],
  amount_total: 1021,
  invoice_pdf_report_id: false,
  message_main_attachment_id: false,
  ubl_cii_xml_id: false,
  attachment_ids: [],
  ...fields,
})
const MOVES = [
  // Already in Paperless: skip.
  move({
    id: 1,
    name: 'BILL/2026/03/0001',
    ref: 'F-2026-0041',
    message_main_attachment_id: [31, 'a.pdf'],
  }),
  // Its PDF is in Paperless already: a checksum match.
  move({
    id: 2,
    name: 'BILL/2026/03/0002',
    ref: 'F-2026-0042',
    message_main_attachment_id: [32, 'b.pdf'],
    attachment_ids: [32, 33],
  }),
  // New, PDF only.
  move({
    id: 3,
    name: 'BILL/2026/03/0003',
    ref: 'F-2026-0043',
    message_main_attachment_id: [34, 'c.pdf'],
  }),
  // No file at all.
  move({id: 4, name: 'BILL/2026/03/0004', ref: 'F-2026-0044'}),
  // A partner that is not in the map.
  move({
    id: 5,
    name: 'BILL/2026/03/0005',
    ref: 'X-1',
    commercial_partner_id: [13, 'Fournisseur Exemplaire SA'],
    message_main_attachment_id: [35, 'e.pdf'],
  }),
  // New, PDF + XML: the original, then its linked E-invoice.
  move({
    id: 6,
    name: 'BILL/2026/03/0006',
    ref: 'F-2026-0046',
    message_main_attachment_id: [36, 'f.pdf'],
    ubl_cii_xml_id: [37, 'f.xml'],
  }),
  // XML only, its PDF added to Paperless by hand: a content match.
  move({
    id: 7,
    name: 'BILL/2026/03/0007',
    ref: 'F-2026-0047',
    ubl_cii_xml_id: [38, 'g.xml'],
  }),
  // Paperless refuses its file; the moves after it still sync.
  move({
    id: 8,
    name: 'BILL/2026/03/0008',
    ref: 'F-2026-0048',
    message_main_attachment_id: [39, 'broken.pdf'],
  }),
  // A customer credit note, new, PDF only.
  move({
    id: 9,
    move_type: 'out_refund',
    name: 'RINV/2026/00001',
    commercial_partner_id: [12, 'Client Fictif SA'],
    amount_total: 90.75,
    invoice_pdf_report_id: [40, 'RINV_2026_00001.pdf'],
  }),
]
// A bill with a UBL and no PDF has its UBL read for an embedded PDF, so it
// must be a real one.
const UBL = readFileSync(
  nodePath.join(
    nodePath.dirname(fileURLToPath(import.meta.url)),
    'fixtures',
    'invoice-minimal.xml'
  )
)
const ATTACHMENTS: Record<
  number,
  {name: string; mimetype: string; bytes: Buffer}
> = {
  31: {name: 'a.pdf', mimetype: 'application/pdf', bytes: pdf('a')},
  32: {name: 'b.pdf', mimetype: 'application/pdf', bytes: pdf('b')},
  33: {
    name: 'conditions.pdf',
    mimetype: 'application/pdf',
    bytes: pdf('conditions'),
  },
  34: {name: 'c.pdf', mimetype: 'application/pdf', bytes: pdf('c')},
  35: {name: 'e.pdf', mimetype: 'application/pdf', bytes: pdf('e')},
  36: {name: 'f.pdf', mimetype: 'application/pdf', bytes: pdf('f')},
  37: {name: 'f.xml', mimetype: 'application/xml', bytes: UBL},
  38: {name: 'g.xml', mimetype: 'application/xml', bytes: UBL},
  39: {name: 'broken.pdf', mimetype: 'application/pdf', bytes: pdf('broken')},
  40: {
    name: 'RINV_2026_00001.pdf',
    mimetype: 'application/pdf',
    bytes: pdf('rinv'),
  },
}

/** A rendering that needs no Typst: the e-invoice tests cover the real one. */
const render: Render = async (ubl) => pdf(`e-invoice of ${ubl.name}`)

interface StoredDocument {
  id: number
  title: string
  correspondent: number | null
  document_type: number | null
  storage_path: number | null
  tags: number[]
  created: string
  custom_fields: {field: number; value: unknown}[]
  content: string
  checksum: string
  file: string
}

/**
 * A Paperless in memory. Like 3.3: a PATCH of custom_fields replaces the
 * list (T8) and writes the back-link of a document link; an upload does not.
 * A deleted document is gone from every answer, but the links to it stay,
 * and a PATCH that sends one back is refused (T13).
 */
class FakePaperless {
  documents = new Map<number, StoredDocument>()
  tasks = new Map<string, number | 'failed'>()
  #next = 500

  constructor() {
    this.add({
      id: 100,
      title: 'a',
      created: '2026-03-02',
      checksum: sha256(pdf('a')),
      custom_fields: [
        {field: FIELD.odooId, value: 1},
        {field: FIELD.amount, value: 'EUR1021.00'},
      ],
    })
    this.add({
      id: 101,
      title: 'scan b',
      created: '2026-03-02',
      checksum: sha256(pdf('b')),
    })
    this.add({
      id: 102,
      title: 'scan g',
      created: '2026-03-02',
      content: 'Facture F 2026 0047',
      checksum: sha256(pdf('g')),
    })
  }

  add(fields: Partial<StoredDocument> & {id: number}) {
    this.documents.set(fields.id, {
      title: '',
      correspondent: 40,
      document_type: TYPE.invoice,
      storage_path: 30,
      tags: [20],
      created: '2026-03-02',
      custom_fields: [],
      content: '',
      checksum: '',
      file: '',
      ...fields,
    })
  }

  handle(method: string, url: URL, body: unknown): unknown {
    const path = url.pathname
    const page = (results: unknown[]) => ({
      count: results.length,
      next: null,
      previous: null,
      results,
    })
    if (method === 'GET' && path === '/api/document_types/') {
      return page([
        {id: 1, name: 'Invoice'},
        {id: 2, name: 'Credit note'},
        {id: 3, name: 'E-invoice'},
      ])
    }
    if (method === 'GET' && path === '/api/custom_fields/') {
      return page([
        {id: FIELD.amount, name: 'Amount', data_type: 'monetary'},
        {id: FIELD.odooId, name: 'Odoo ID', data_type: 'integer'},
        {id: FIELD.eInvoice, name: 'E-invoice', data_type: 'documentlink'},
      ])
    }
    if (method === 'GET' && path === '/api/tags/')
      return page([
        {id: 20, name: 'example-co'},
        {id: 21, name: 'peppol'},
        {id: INBOX, name: 'inbox'},
      ])
    if (method === 'GET' && path === '/api/storage_paths/')
      return page([
        {id: 30, name: 'Example - Purchase'},
        {id: 31, name: 'Example - Sales'},
      ])
    if (method === 'GET' && path === '/api/correspondents/') {
      return page([
        {id: 40, name: 'Exemple Fournisseur'},
        {id: 41, name: 'Client Fictif'},
        {id: 42, name: 'Fournisseur Exemplaire'},
      ])
    }
    if (method === 'GET' && path === '/api/documents/') {
      const q = url.searchParams
      let found = [...this.documents.values()]
      const query = q.get('custom_field_query')
      if (query !== null) {
        const [field, op, value] = JSON.parse(query) as [
          number,
          string,
          unknown,
        ]
        found = found.filter((d) =>
          d.custom_fields.some(
            (f) => f.field === field && (op === 'exists' || f.value === value)
          )
        )
      }
      const ids = q.get('id__in')
      if (ids !== null) {
        found = found.filter((d) => ids.split(',').map(Number).includes(d.id))
      }
      const checksum = q.get('checksum__iexact')
      if (checksum !== null)
        found = found.filter((d) => d.checksum === checksum)
      const correspondent = q.get('correspondent__id')
      if (correspondent !== null)
        found = found.filter((d) => d.correspondent === Number(correspondent))
      const types = q.get('document_type__id__in')
      if (types !== null)
        found = found.filter((d) =>
          types
            .split(',')
            .map(Number)
            .includes(d.document_type ?? -1)
        )
      const fields = q.get('fields')?.split(',') ?? []
      return page(
        found.map((d) =>
          Object.fromEntries(
            Object.entries(d).filter(([key]) => fields.includes(key))
          )
        )
      )
    }
    if (method === 'POST' && path === '/api/documents/post_document/') {
      const form = body as FormData
      const file = form.get('document') as File
      const task = `task-${this.tasks.size + 1}`
      if (file.name === 'broken.pdf') {
        this.tasks.set(task, 'failed')
        return task
      }
      const id = this.#next++
      this.tasks.set(task, id)
      const customFields = JSON.parse(
        form.get('custom_fields') as string
      ) as Record<string, unknown>
      return file.arrayBuffer().then((bytes) => {
        this.add({
          id,
          title: form.get('title') as string,
          correspondent: Number(form.get('correspondent')),
          document_type: Number(form.get('document_type')),
          storage_path: Number(form.get('storage_path')),
          // Consuming adds the inbox tag, whatever the upload asks (T12).
          tags: [...form.getAll('tags').map(Number), INBOX],
          created: form.get('created') as string,
          custom_fields: Object.entries(customFields).map(([field, value]) => ({
            field: Number(field),
            value,
          })),
          checksum: sha256(Buffer.from(bytes)),
          file: file.name,
        })
        return task
      })
    }
    if (method === 'GET' && path === '/api/tasks/') {
      const id = this.tasks.get(url.searchParams.get('task_id') ?? '')
      return id === 'failed'
        ? [{status: 'failure', result: 'broken.pdf: not a PDF'}]
        : [
            {
              status: 'success',
              result: 'Success',
              result_data: {document_id: id},
            },
          ]
    }
    const patch = /^\/api\/documents\/(\d+)\/$/.exec(path)
    if (method === 'PATCH' && patch !== null) {
      const document = this.documents.get(Number(patch[1]))!
      const changes = body as Record<string, unknown>
      const sent = (changes['custom_fields'] ?? []) as {
        field: number
        value: unknown
      }[]
      const targets = sent
        .filter((f) => f.field === FIELD.eInvoice && Array.isArray(f.value))
        .flatMap((f) => f.value as number[])
      if (targets.some((target) => !this.documents.has(target))) {
        return Response.json(
          {
            custom_fields: [
              {
                non_field_errors: [
                  "Some documents in value don't exist or were specified twice.",
                ],
              },
            ],
          },
          {status: 400}
        )
      }
      for (const [key, value] of Object.entries(changes)) {
        ;(document as unknown as Record<string, unknown>)[key] = value
      }
      const link = document.custom_fields.find(
        (f) => f.field === FIELD.eInvoice
      )
      for (const target of (link?.value as number[] | undefined) ?? []) {
        const other = this.documents.get(target)!
        if (!other.custom_fields.some((f) => f.field === FIELD.eInvoice)) {
          other.custom_fields.push({
            field: FIELD.eInvoice,
            value: [document.id],
          })
        }
      }
      return document
    }
    throw new Error(`unexpected ${method} ${path}`)
  }

  /** The value of a custom field on a document. */
  field(id: number, field: number): unknown {
    return this.documents.get(id)?.custom_fields.find((f) => f.field === field)
      ?.value
  }

  byOdooId(odooId: number): StoredDocument[] {
    return [...this.documents.values()].filter(
      (d) => this.field(d.id, FIELD.odooId) === odooId
    )
  }
}

interface Call {
  method: string
  url: URL
  body: unknown
}

function fetchFor(paperless: FakePaperless, calls: Call[]) {
  const fetch = async (input: string, init: RequestInit) => {
    const url = new URL(input)
    const method = init.method ?? 'GET'
    const body =
      typeof init.body === 'string' ? JSON.parse(init.body) : init.body
    calls.push({method, url, body})
    if (url.origin === PAPERLESS) {
      const answer = await paperless.handle(method, url, body)
      return answer instanceof Response ? answer : Response.json(answer)
    }
    switch (`${method} ${url.pathname}`) {
      case 'POST /json/2/account.move/search_read':
        return Response.json(MOVES)
      case 'POST /json/2/res.partner/read':
        return Response.json([
          {id: 11, vat: 'BE0000000097'},
          {id: 12, vat: 'BE0000000196'},
          {id: 13, vat: 'BE0000000295'},
        ])
      case 'POST /json/2/ir.attachment/read': {
        const {ids, fields} = body as {ids: number[]; fields: string[]}
        return Response.json(
          ids.map((id) => {
            const attachment = ATTACHMENTS[id]!
            return fields.includes('raw')
              ? {id, raw: attachment.bytes.toString('base64'), checksum: false}
              : {id, name: attachment.name, mimetype: attachment.mimetype}
          })
        )
      }
    }
    throw new Error(`unexpected ${method} ${input}`)
  }
  return fetch as unknown as typeof globalThis.fetch
}

let dir = ''
let configFile = ''
let config: Config
beforeAll(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'odoo-paperless-sync-'))
  configFile = nodePath.join(dir, 'config.yaml')
  await writeFile(configFile, CONFIG)
  config = await loadConfig(configFile)
})
afterAll(async () => {
  await rm(dir, {recursive: true, force: true})
})

async function run(
  options: {since?: string; dryRun: boolean},
  paperless = new FakePaperless()
) {
  const calls: Call[] = []
  const fetch = fetchFor(paperless, calls)
  const out: string[] = []
  const err: string[] = []
  const code = await sync(
    new Odoo({url: ODOO, apiKey: 'k', fetch}),
    new Paperless({url: PAPERLESS, token: 't', fetch, sleep: async () => {}}),
    config,
    configFile,
    options,
    {out: (line) => out.push(line), err: (line) => err.push(line)},
    render
  )
  return {code, out, err, calls, paperless}
}

const FAILURES = [
  'BILL/2026/03/0004 (F-2026-0044): failed: missing file: the move has no PDF and no UBL in Odoo',
  'BILL/2026/03/0005 (X-1): failed: unmapped partner Fournisseur Exemplaire SA, BE0000000295',
]
const UNMAPPED = () =>
  `unmapped partner Fournisseur Exemplaire SA, BE0000000295: add it under correspondents in ${configFile}; closest correspondent: Fournisseur Exemplaire`

test('--dry-run prints one line per move, and the unmapped partners', async () => {
  const {code, out, err} = await run({dryRun: true})
  expect(out).toEqual([
    'BILL/2026/03/0001 (F-2026-0041): skip',
    'BILL/2026/03/0002 (F-2026-0042): original checksum match #101 (fill Odoo ID, Amount); not uploaded: conditions.pdf',
    'BILL/2026/03/0003 (F-2026-0043): upload original',
    'BILL/2026/03/0006 (F-2026-0046): upload original; render and upload e-invoice',
    'BILL/2026/03/0007 (F-2026-0047): original content match #102 (fill Odoo ID, Amount); render and upload e-invoice',
    'BILL/2026/03/0008 (F-2026-0048): upload original',
    'RINV/2026/00001: upload original',
  ])
  expect(err).toEqual([...FAILURES, UNMAPPED()])
  expect(code).toBe(1)
})

/** Every call to Odoo is a read, and with `paperlessReads`, every call to Paperless too. */
function expectReads(calls: Call[], paperlessReads: boolean) {
  for (const call of calls) {
    if (call.url.origin === ODOO) {
      expect(call.method).toBe('POST')
      expect(call.url.pathname).toMatch(/\/(search_read|read)$/)
    } else if (paperlessReads) {
      expect(call.method).toBe('GET')
    }
  }
}

test('--dry-run makes no write call, to Odoo or to Paperless', async () => {
  const {calls} = await run({dryRun: true})
  expectReads(calls, true)
})

test('--since reaches the Odoo search', async () => {
  const {calls} = await run({dryRun: true, since: '2026-03-01'})
  const search = calls.find((call) =>
    call.url.pathname.endsWith('/search_read')
  )
  expect(search?.body).toHaveProperty('domain')
  expect((search!.body as {domain: unknown[]}).domain).toContainEqual([
    'invoice_date',
    '>=',
    '2026-03-01',
  ])
})

test('sync carries the plan out, and a failing move does not stop the others', async () => {
  const {code, out, err, calls, paperless} = await run({dryRun: false})
  expect(out).toEqual([
    'BILL/2026/03/0001 (F-2026-0041): skip',
    'BILL/2026/03/0002 (F-2026-0042): original checksum match #101 (fill Odoo ID, Amount); not uploaded: conditions.pdf',
    'BILL/2026/03/0003 (F-2026-0043): uploaded original #500',
    'BILL/2026/03/0006 (F-2026-0046): uploaded original #501; rendered and uploaded e-invoice #502',
    'BILL/2026/03/0007 (F-2026-0047): original content match #102 (fill Odoo ID, Amount); rendered and uploaded e-invoice #503',
    'RINV/2026/00001: uploaded original #504',
  ])
  expect(err).toEqual([
    ...FAILURES.slice(0, 2),
    'BILL/2026/03/0008 (F-2026-0048): failed: paperless could not consume broken.pdf: broken.pdf: not a PDF',
    UNMAPPED(),
  ])
  expect(code).toBe(1)
  expectReads(calls, false)

  // A matched document: Odoo ID stamped, its empty fields filled, nothing else.
  const matched = paperless.documents.get(101)!
  expect(matched.custom_fields).toEqual([
    {field: FIELD.odooId, value: 2},
    {field: FIELD.amount, value: 'EUR1021.00'},
  ])
  expect(matched.title).toBe('scan b')

  // A new original: byte for byte, with its metadata.
  const original = paperless.documents.get(501)!
  expect(original).toMatchObject({
    title: 'F-2026-0046',
    correspondent: 40,
    document_type: TYPE.invoice,
    storage_path: 30,
    tags: [20, 21],
    created: '2026-03-02',
    checksum: sha256(pdf('f')),
    file: 'f.pdf',
  })
  // The E-invoice, linked both ways; the Amount on the original only.
  const eInvoice = paperless.documents.get(502)!
  expect(eInvoice).toMatchObject({
    title: 'F-2026-0046 (e-invoice)',
    document_type: TYPE.eInvoice,
    file: 'f.pdf',
    checksum: sha256(pdf('e-invoice of f.xml')),
  })
  expect(paperless.field(502, FIELD.eInvoice)).toEqual([501])
  expect(paperless.field(501, FIELD.eInvoice)).toEqual([502])
  expect(paperless.field(102, FIELD.eInvoice)).toEqual([503])
  expect(paperless.field(503, FIELD.eInvoice)).toEqual([102])

  // No new document is left in the inbox (T12).
  for (const id of [500, 501, 502, 503, 504]) {
    expect(paperless.documents.get(id)?.tags, `document ${id}`).not.toContain(
      INBOX
    )
  }

  // Exactly one document per move has an Amount.
  for (const odooId of [1, 2, 3, 6, 7, 9]) {
    const withAmount = paperless
      .byOdooId(odooId)
      .filter((d) => paperless.field(d.id, FIELD.amount) != null)
    expect(withAmount, `move ${odooId}`).toHaveLength(1)
  }
  expect(paperless.field(504, FIELD.amount)).toBe('EUR-90.75')
  expect(paperless.documents.get(504)).toMatchObject({
    document_type: TYPE.creditNote,
    storage_path: 31,
    correspondent: 41,
  })
})

test('a second sync straight after plans skip for every move and writes nothing', async () => {
  const {paperless} = await run({dryRun: false})
  const again = await run({dryRun: false}, paperless)
  expect(again.out).toEqual([
    'BILL/2026/03/0001 (F-2026-0041): skip',
    'BILL/2026/03/0002 (F-2026-0042): skip',
    'BILL/2026/03/0003 (F-2026-0043): skip',
    'BILL/2026/03/0006 (F-2026-0046): skip',
    'BILL/2026/03/0007 (F-2026-0047): skip',
    'RINV/2026/00001: skip',
  ])
  // Only the moves that failed before fail again; the refused upload is retried.
  expect(again.err[2]).toMatch(
    /^BILL\/2026\/03\/0008 .*: failed: paperless could not consume broken\.pdf/
  )
  const writes = again.calls.filter(
    (call) =>
      call.method !== 'GET' &&
      call.url.origin === PAPERLESS &&
      !call.url.pathname.endsWith('/post_document/')
  )
  expect(writes).toEqual([])
  expect(
    again.calls
      .filter((call) => call.url.pathname.endsWith('/post_document/'))
      .map(() => 'upload')
  ).toEqual(['upload'])
})

test('a link to a deleted e-invoice is replaced by a new one, linked both ways (T13)', async () => {
  const {paperless} = await run({dryRun: false})
  // Move 6's original is #501 and its e-invoice #502; move 7's original is
  // #102 and its e-invoice #503. Deleting both leaves the originals' links.
  paperless.documents.delete(502)
  paperless.documents.delete(503)
  expect(paperless.field(501, FIELD.eInvoice)).toEqual([502])

  const planned = await run({dryRun: true}, paperless)
  expect(planned.out).toEqual([
    'BILL/2026/03/0001 (F-2026-0041): skip',
    'BILL/2026/03/0002 (F-2026-0042): skip',
    'BILL/2026/03/0003 (F-2026-0043): skip',
    'BILL/2026/03/0006 (F-2026-0046): original linked #501 (stale E-invoice link #502); render and upload e-invoice',
    'BILL/2026/03/0007 (F-2026-0047): original linked #102 (stale E-invoice link #503); render and upload e-invoice',
    'BILL/2026/03/0008 (F-2026-0048): upload original',
    'RINV/2026/00001: skip',
  ])

  const healed = await run({dryRun: false}, paperless)
  expect(healed.out).toEqual([
    'BILL/2026/03/0001 (F-2026-0041): skip',
    'BILL/2026/03/0002 (F-2026-0042): skip',
    'BILL/2026/03/0003 (F-2026-0043): skip',
    'BILL/2026/03/0006 (F-2026-0046): original linked #501 (stale E-invoice link #502); rendered and uploaded e-invoice #505',
    'BILL/2026/03/0007 (F-2026-0047): original linked #102 (stale E-invoice link #503); rendered and uploaded e-invoice #506',
    'RINV/2026/00001: skip',
  ])
  expect(healed.err.filter((line) => /000[67]/.test(line))).toEqual([])
  expect(paperless.field(501, FIELD.eInvoice)).toEqual([505])
  expect(paperless.field(505, FIELD.eInvoice)).toEqual([501])
  expect(paperless.field(102, FIELD.eInvoice)).toEqual([506])
  expect(paperless.field(506, FIELD.eInvoice)).toEqual([102])
  // The Amount stays on the original only.
  expect(paperless.field(505, FIELD.amount)).toBeUndefined()

  const again = await run({dryRun: false}, paperless)
  expect(again.out.every((line) => line.endsWith(': skip'))).toBe(true)
  expect(again.out).toHaveLength(6)
})

test('an e-invoice whose original was deleted is linked to the new one at once (T13)', async () => {
  const {paperless} = await run({dryRun: false})
  paperless.documents.delete(501)
  expect(paperless.field(502, FIELD.eInvoice)).toEqual([501])

  const healed = await run({dryRun: false}, paperless)
  expect(healed.out).toContain(
    'BILL/2026/03/0006 (F-2026-0046): uploaded original #505; e-invoice #502 (stale E-invoice link #501)'
  )
  expect(paperless.field(505, FIELD.eInvoice)).toEqual([502])
  expect(paperless.field(502, FIELD.eInvoice)).toEqual([505])

  const again = await run({dryRun: false}, paperless)
  expect(again.out).toContain('BILL/2026/03/0006 (F-2026-0046): skip')
})

test('the closest correspondent: a name inside the other first, else the fewest edits', () => {
  const names = ['Exemple', 'Exemple Fournisseur', 'Client Fictif']
  expect(closestName('Exemple Fournisseur SRL', names)).toBe(
    'Exemple Fournisseur'
  )
  expect(closestName('Client Fictive SA', names)).toBe('Client Fictif')
  expect(closestName('Anything', [])).toBeUndefined()
})
