import {createHash} from 'node:crypto'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {afterAll, beforeAll, expect, test} from 'vitest'
import {loadConfig, type Config} from '../src/config.ts'
import {Odoo} from '../src/odoo.ts'
import {Paperless} from '../src/paperless.ts'
import {closestName, sync} from '../src/sync.ts'
import {CONFIG} from './utils/config.ts'

// Synthetic hosts, moves, partners and documents (T10).
const ODOO = 'https://odoo.example.com'
const PAPERLESS = 'http://paperless.example.org:8000'
const PDF = Buffer.from('%PDF-1.7 F-2026-0042')
const SHA = createHash('sha256').update(PDF).digest('hex')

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
  // Its PDF is in Paperless, from an email: a checksum match.
  move({
    id: 2,
    name: 'BILL/2026/03/0002',
    ref: 'F-2026-0042',
    message_main_attachment_id: [32, 'b.pdf'],
    attachment_ids: [32, 33],
  }),
  // New.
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
]
const ATTACHMENTS: Record<
  number,
  {name: string; mimetype: string; bytes: Buffer}
> = {
  31: {
    name: 'a.pdf',
    mimetype: 'application/pdf',
    bytes: Buffer.from('%PDF-1.7 a'),
  },
  32: {name: 'b.pdf', mimetype: 'application/pdf', bytes: PDF},
  33: {
    name: 'conditions.pdf',
    mimetype: 'application/pdf',
    bytes: Buffer.from('%PDF-1.7 c'),
  },
  34: {
    name: 'c.pdf',
    mimetype: 'application/pdf',
    bytes: Buffer.from('%PDF-1.7 d'),
  },
  35: {
    name: 'e.pdf',
    mimetype: 'application/pdf',
    bytes: Buffer.from('%PDF-1.7 e'),
  },
}

const page = (results: unknown[]) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
})
const doc = (id: number, fields: Record<string, unknown> = {}) => ({
  id,
  title: `doc ${id}`,
  correspondent: 40,
  document_type: 1,
  storage_path: 30,
  tags: [20],
  created: '2026-03-02',
  custom_fields: [],
  ...fields,
})

interface Call {
  method: string
  url: URL
  body: unknown
}

function stub() {
  const calls: Call[] = []
  const fetch = async (input: string, init: RequestInit) => {
    const url = new URL(input)
    const method = init.method ?? 'GET'
    const body =
      typeof init.body === 'string' ? JSON.parse(init.body) : init.body
    calls.push({method, url, body})
    const at = `${method} ${url.origin}${url.pathname}`
    switch (at) {
      case `POST ${ODOO}/json/2/account.move/search_read`:
        return Response.json(MOVES)
      case `POST ${ODOO}/json/2/res.partner/read`:
        return Response.json([
          {id: 11, vat: 'BE0000000097'},
          {id: 13, vat: 'BE0000000295'},
        ])
      case `POST ${ODOO}/json/2/ir.attachment/read`: {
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
      case `GET ${PAPERLESS}/api/document_types/`:
        return Response.json(
          page([
            {id: 1, name: 'Invoice'},
            {id: 2, name: 'Credit note'},
            {id: 3, name: 'E-invoice'},
          ])
        )
      case `GET ${PAPERLESS}/api/custom_fields/`:
        return Response.json(
          page([
            {id: 10, name: 'Amount', data_type: 'monetary'},
            {id: 11, name: 'Odoo ID', data_type: 'integer'},
            {id: 12, name: 'E-invoice', data_type: 'documentlink'},
          ])
        )
      case `GET ${PAPERLESS}/api/tags/`:
        return Response.json(
          page([
            {id: 20, name: 'example-co'},
            {id: 21, name: 'peppol'},
          ])
        )
      case `GET ${PAPERLESS}/api/storage_paths/`:
        return Response.json(
          page([
            {id: 30, name: 'Example - Purchase'},
            {id: 31, name: 'Example - Sales'},
          ])
        )
      case `GET ${PAPERLESS}/api/correspondents/`:
        return Response.json(
          page([
            {id: 40, name: 'Exemple Fournisseur'},
            {id: 41, name: 'Client Fictif'},
            {id: 42, name: 'Fournisseur Exemplaire'},
          ])
        )
      case `GET ${PAPERLESS}/api/documents/`: {
        const query = url.searchParams.get('custom_field_query')
        if (query !== null) {
          const [, , odooId] = JSON.parse(query) as [number, string, number]
          return Response.json(
            page(
              odooId === 1
                ? [
                    doc(100, {
                      custom_fields: [
                        {field: 11, value: 1},
                        {field: 10, value: 'EUR1021.00'},
                      ],
                    }),
                  ]
                : []
            )
          )
        }
        if (url.searchParams.has('checksum__iexact')) {
          return Response.json(
            page(
              url.searchParams.get('checksum__iexact') === SHA ? [doc(101)] : []
            )
          )
        }
        return Response.json(page([]))
      }
    }
    throw new Error(`unexpected ${at}`)
  }
  return {calls, fetch: fetch as unknown as typeof globalThis.fetch}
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

async function run(options: {since?: string; dryRun: boolean}) {
  const {calls, fetch} = stub()
  const out: string[] = []
  const err: string[] = []
  const code = await sync(
    new Odoo({url: ODOO, apiKey: 'k', fetch}),
    new Paperless({url: PAPERLESS, token: 't', fetch}),
    config,
    configFile,
    options,
    {out: (line) => out.push(line), err: (line) => err.push(line)}
  )
  return {code, out, err, calls}
}

test('--dry-run prints one line per move, and the unmapped partners', async () => {
  const {code, out, err} = await run({dryRun: true})
  expect(out).toEqual([
    'BILL/2026/03/0001 (F-2026-0041): skip',
    'BILL/2026/03/0002 (F-2026-0042): original checksum match #101 (fill Odoo ID, Amount); not uploaded: conditions.pdf',
    'BILL/2026/03/0003 (F-2026-0043): upload original',
  ])
  expect(err).toEqual([
    'BILL/2026/03/0004 (F-2026-0044): failed: missing file: the move has no PDF and no UBL in Odoo',
    'BILL/2026/03/0005 (X-1): failed: unmapped partner Fournisseur Exemplaire SA, BE0000000295',
    `unmapped partner Fournisseur Exemplaire SA, BE0000000295: add it under correspondents in ${configFile}; closest correspondent: Fournisseur Exemplaire`,
  ])
  expect(code).toBe(1)
})

test('--dry-run makes no write call, to Odoo or to Paperless', async () => {
  const {calls} = await run({dryRun: true})
  for (const call of calls) {
    if (call.url.origin === ODOO) {
      expect(call.method).toBe('POST')
      expect(call.url.pathname).toMatch(/\/(search_read|read)$/)
    } else {
      expect(call.method).toBe('GET')
    }
  }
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

test('without --dry-run, nothing is called yet', async () => {
  const {calls, fetch} = stub()
  await expect(
    sync(
      new Odoo({url: ODOO, apiKey: 'k', fetch}),
      new Paperless({url: PAPERLESS, token: 't', fetch}),
      config,
      configFile,
      {dryRun: false},
      {out: () => {}, err: () => {}}
    )
  ).rejects.toThrow(
    'odoo-paperless sync can only plan yet; run it with --dry-run'
  )
  expect(calls).toEqual([])
})

test('the closest correspondent: a name inside the other first, else the fewest edits', () => {
  const names = ['Exemple', 'Exemple Fournisseur', 'Client Fictif']
  expect(closestName('Exemple Fournisseur SRL', names)).toBe(
    'Exemple Fournisseur'
  )
  expect(closestName('Client Fictive SA', names)).toBe('Client Fictif')
  expect(closestName('Anything', [])).toBeUndefined()
})
