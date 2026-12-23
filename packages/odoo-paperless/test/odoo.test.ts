import {createHash} from 'node:crypto'
import {expect, test} from 'vitest'
import {Odoo} from '../src/odoo.ts'

// Synthetic records (T10): no real partner, VAT number or host.
const URL = 'https://odoo.example.com'
const KEY = 'key-for-tests'

type Call = {url: string; init: RequestInit; body: Record<string, unknown>}

/**
 * A `fetch` that answers each `<model>/<method>` from `routes`, and records
 * every call.
 */
function stub(routes: Record<string, (body: any) => unknown>) {
  const calls: Call[] = []
  // The client always sends a string URL and a JSON string body.
  const fetch = async (url: string, init: RequestInit & {body: string}) => {
    const body = JSON.parse(init.body)
    calls.push({url, init, body})
    const route = url.replace(`${URL}/json/2/`, '')
    const answer = routes[route]
    if (answer === undefined) throw new Error(`unexpected call to ${url}`)
    const result = answer(body)
    return result instanceof Response ? result : Response.json(result)
  }
  return {calls, fetch: fetch as unknown as typeof globalThis.fetch}
}

/** Every call went to a read method. */
function expectOnlyReads(calls: Call[]) {
  expect(calls.length).toBeGreaterThan(0)
  for (const {url, init} of calls) {
    expect(url).toMatch(/\/json\/2\/[a-z.]+\/(search_read|read)$/)
    expect(init.method).toBe('POST')
  }
}

const BILL = {
  id: 7,
  move_type: 'in_invoice',
  name: 'BILL/2026/03/0001',
  ref: 'F-2026-0042',
  invoice_date: '2026-03-02',
  commercial_partner_id: [11, 'Exemple Fournisseur SRL'],
  currency_id: [1, 'EUR'],
  amount_total: 1021,
  invoice_pdf_report_id: false,
  message_main_attachment_id: [31, 'F-2026-0042.pdf'],
  ubl_cii_xml_id: false,
  attachment_ids: [31, 32],
}
const INVOICE = {
  id: 9,
  move_type: 'out_refund',
  name: 'RINV/2026/00002',
  ref: false,
  invoice_date: '2026-04-15',
  commercial_partner_id: [12, 'Client Fictif SA'],
  currency_id: [1, 'EUR'],
  amount_total: 90.75,
  invoice_pdf_report_id: [41, 'RINV_2026_00002.pdf'],
  message_main_attachment_id: false,
  ubl_cii_xml_id: [42, 'RINV_2026_00002_ubl_bis3.xml'],
  attachment_ids: [],
}

const routes = {
  'account.move/search_read': () => [BILL, INVOICE],
  'res.partner/read': () => [
    {id: 11, vat: 'BE0000000097'},
    {id: 12, vat: false},
  ],
}

test('moves lists the posted moves of the four types, with what sync needs', async () => {
  const {calls, fetch} = stub(routes)
  const odoo = new Odoo({url: `${URL}/`, apiKey: KEY, fetch})
  expect(await odoo.moves()).toEqual([
    {
      id: 7,
      type: 'in_invoice',
      name: 'BILL/2026/03/0001',
      ref: 'F-2026-0042',
      date: '2026-03-02',
      partner: {id: 11, name: 'Exemple Fournisseur SRL', vat: 'BE0000000097'},
      currency: 'EUR',
      amountTotal: 1021,
      invoicePdfId: undefined,
      mainAttachmentId: 31,
      ublId: undefined,
      attachmentIds: [31, 32],
    },
    {
      id: 9,
      type: 'out_refund',
      name: 'RINV/2026/00002',
      ref: undefined,
      date: '2026-04-15',
      partner: {id: 12, name: 'Client Fictif SA', vat: undefined},
      currency: 'EUR',
      amountTotal: 90.75,
      invoicePdfId: 41,
      mainAttachmentId: undefined,
      ublId: 42,
      attachmentIds: [],
    },
  ])
  expectOnlyReads(calls)
  const [search, partners] = calls
  expect(search?.init.headers).toEqual({
    Authorization: `bearer ${KEY}`,
    'Content-Type': 'application/json',
  })
  expect(search?.url).toBe(`${URL}/json/2/account.move/search_read`)
  expect(search?.body['domain']).toEqual([
    [
      'move_type',
      'in',
      ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'],
    ],
    ['state', '=', 'posted'],
  ])
  expect(search?.body['fields']).toEqual(
    expect.arrayContaining([
      'invoice_pdf_report_id',
      'message_main_attachment_id',
      'ubl_cii_xml_id',
      'attachment_ids',
    ])
  )
  expect(partners?.body).toEqual({ids: [11, 12], fields: ['vat']})
})

test('--since keeps the moves dated on or after that day', async () => {
  const {calls, fetch} = stub(routes)
  await new Odoo({url: URL, apiKey: KEY, fetch}).moves('2026-03-01')
  expect(calls[0]?.body['domain']).toContainEqual([
    'invoice_date',
    '>=',
    '2026-03-01',
  ])
})

test('a since that is not a date is refused before any call', async () => {
  const {calls, fetch} = stub(routes)
  await expect(
    new Odoo({url: URL, apiKey: KEY, fetch}).moves('03/01/2026')
  ).rejects.toThrow('03/01/2026 is not a date; write it as YYYY-MM-DD')
  expect(calls).toEqual([])
})

test('no moves means no partner read', async () => {
  const {calls, fetch} = stub({'account.move/search_read': () => []})
  expect(await new Odoo({url: URL, apiKey: KEY, fetch}).moves()).toEqual([])
  expect(calls).toHaveLength(1)
})

test('attachments are read by id, in the order asked (T1)', async () => {
  const {calls, fetch} = stub({
    'ir.attachment/read': () => [
      {
        id: 42,
        name: 'RINV_2026_00002_ubl_bis3.xml',
        mimetype: 'application/xml',
      },
      {id: 41, name: 'RINV_2026_00002.pdf', mimetype: 'application/pdf'},
    ],
  })
  const odoo = new Odoo({url: URL, apiKey: KEY, fetch})
  expect(await odoo.attachments([41, 42])).toEqual([
    {id: 41, name: 'RINV_2026_00002.pdf', mimetype: 'application/pdf'},
    {id: 42, name: 'RINV_2026_00002_ubl_bis3.xml', mimetype: 'application/xml'},
  ])
  expect(calls[0]?.body).toEqual({ids: [41, 42], fields: ['name', 'mimetype']})
  expectOnlyReads(calls)
  expect(await odoo.attachments([])).toEqual([])
  expect(calls).toHaveLength(1)
})

test('an attachment that does not exist is an error', async () => {
  const {fetch} = stub({'ir.attachment/read': () => []})
  const odoo = new Odoo({url: URL, apiKey: KEY, fetch})
  await expect(odoo.attachments([5])).rejects.toThrow(
    'odoo: attachment 5 does not exist'
  )
  await expect(odoo.attachmentBytes(5)).rejects.toThrow(
    'odoo: attachment 5 does not exist'
  )
})

test('attachment bytes come back exactly as stored', async () => {
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0a])
  const {calls, fetch} = stub({
    'ir.attachment/read': () => [
      {
        id: 31,
        raw: bytes.toString('base64'),
        checksum: createHash('sha1').update(bytes).digest('hex'),
      },
    ],
  })
  const got = await new Odoo({url: URL, apiKey: KEY, fetch}).attachmentBytes(31)
  expect(got.equals(bytes)).toBe(true)
  expect(calls[0]?.body).toEqual({ids: [31], fields: ['raw', 'checksum']})
  expectOnlyReads(calls)
})

test('attachment bytes are also read from the object form of raw', async () => {
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0a])
  const {fetch} = stub({
    'ir.attachment/read': () => [
      {
        id: 31,
        raw: {
          filename: 'F-2026-0042.pdf',
          content: bytes.toString('base64'),
          size: bytes.length,
        },
        checksum: createHash('sha1').update(bytes).digest('hex'),
      },
    ],
  })
  const got = await new Odoo({url: URL, apiKey: KEY, fetch}).attachmentBytes(31)
  expect(got.equals(bytes)).toBe(true)
})

test('bytes that do not match the SHA-1 Odoo keeps are refused', async () => {
  const {fetch} = stub({
    'ir.attachment/read': () => [
      {
        id: 31,
        raw: Buffer.from('%PDF-1.7').toString('base64'),
        checksum: '0'.repeat(40),
      },
    ],
  })
  await expect(
    new Odoo({url: URL, apiKey: KEY, fetch}).attachmentBytes(31)
  ).rejects.toThrow(
    'odoo: attachment 31 did not arrive whole: its SHA-1 is not the one Odoo has; run again'
  )
})

test('a refused key says how to make a new one', async () => {
  const {fetch} = stub({
    'account.move/search_read': () => new Response('{}', {status: 401}),
  })
  await expect(
    new Odoo({url: URL, apiKey: KEY, fetch}).moves()
  ).rejects.toThrow(
    'odoo refused ODOO_API_KEY; make a new key in Odoo, under Preferences > Account Security'
  )
})

test('a call refused with 429 waits, longer each time, and is sent again', async () => {
  const waits: number[] = []
  const answers = [
    new Response('', {status: 429}),
    new Response('', {status: 429, headers: {'Retry-After': '30'}}),
    new Response('', {status: 429, headers: {'Retry-After': '9999'}}),
  ]
  const {calls, fetch} = stub({
    'account.move/search_read': () => answers.shift() ?? [],
  })
  const odoo = new Odoo({
    url: URL,
    apiKey: KEY,
    fetch,
    sleep: async (ms) => void waits.push(ms),
  })
  expect(await odoo.moves()).toEqual([])
  expect(waits).toEqual([5_000, 30_000, 120_000])
  expect(calls).toHaveLength(4)
  expect(calls[3]?.body).toEqual(calls[0]?.body)
  expectOnlyReads(calls)
})

test('a call still refused with 429 after the last wait is an error', async () => {
  const waits: number[] = []
  const {calls, fetch} = stub({
    'account.move/search_read': () => new Response('', {status: 429}),
  })
  const odoo = new Odoo({
    url: URL,
    apiKey: KEY,
    fetch,
    sleep: async (ms) => void waits.push(ms),
  })
  await expect(odoo.moves()).rejects.toThrow('odoo: too many requests')
  expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000])
  expect(calls).toHaveLength(6)
})

test('an Odoo error gives its message', async () => {
  const {fetch} = stub({
    'account.move/search_read': () =>
      Response.json(
        {name: 'odoo.exceptions.AccessError', message: 'You are not allowed'},
        {status: 403}
      ),
  })
  await expect(
    new Odoo({url: URL, apiKey: KEY, fetch}).moves()
  ).rejects.toThrow(
    'odoo: account.move/search_read failed with 403: You are not allowed'
  )
})

test('an answer of the wrong shape is an error, not a guess', async () => {
  const {fetch} = stub({
    'account.move/search_read': () => [{...BILL, move_type: 'entry'}],
  })
  await expect(
    new Odoo({url: URL, apiKey: KEY, fetch}).moves()
  ).rejects.toThrow()
})

test('the public methods are the three read ones above', () => {
  // A new method must add its own expectOnlyReads test.
  expect(
    Object.getOwnPropertyNames(Odoo.prototype).filter(
      (name) => name !== 'constructor'
    )
  ).toEqual(['moves', 'attachments', 'attachmentBytes'])
})
