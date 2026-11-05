import {writeFile, mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {afterAll, beforeAll, expect, test} from 'vitest'
import {loadConfig, type Config} from '../src/config.ts'
import {Paperless, type PaperlessDocument} from '../src/paperless.ts'
import {CONFIG} from './utils/config.ts'

// Synthetic host, token and names (T10).
const HOST = 'http://paperless.example.org:8000'
const TOKEN = 'token-for-tests'

interface Call {
  method: string
  path: string
  query: URLSearchParams
  headers: Record<string, string>
  body: RequestInit['body']
}
type Route = (call: Call) => unknown

/**
 * A `fetch` that answers `<METHOD> <path>` from `routes` and records every
 * call. A route returning a Response is sent as it is; anything else as JSON.
 */
function stub(routes: Record<string, Route>) {
  const calls: Call[] = []
  // The client always sends a string URL.
  const fetch = async (url: string, init: RequestInit) => {
    const parsed = new URL(url)
    const call: Call = {
      method: init.method ?? 'GET',
      path: parsed.pathname,
      query: parsed.searchParams,
      headers: init.headers as Record<string, string>,
      body: init.body,
    }
    expect(url.startsWith(`${HOST}/api/`)).toBe(true)
    calls.push(call)
    const route = routes[`${call.method} ${call.path}`]
    if (route === undefined) {
      throw new Error(`unexpected ${call.method} ${call.path}`)
    }
    const answer = route(call)
    return answer instanceof Response ? answer : Response.json(answer)
  }
  return {calls, fetch: fetch as unknown as typeof globalThis.fetch}
}

const page = (results: unknown[], next: string | null = null) => ({
  count: results.length,
  next,
  previous: null,
  results,
})

const client = (fetch: typeof globalThis.fetch) =>
  new Paperless({
    url: `${HOST}/`,
    token: TOKEN,
    fetch,
    sleep: async () => {},
    pollInterval: 1000,
    pollTimeout: 3000,
  })

let dir = ''
let configFile = ''
let config: Config
beforeAll(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'odoo-paperless-paperless-'))
  configFile = nodePath.join(dir, 'config.yaml')
  await writeFile(configFile, CONFIG)
  config = await loadConfig(configFile)
})
afterAll(async () => {
  await rm(dir, {recursive: true, force: true})
})

const SCHEMA_ROUTES: Record<string, Route> = {
  'GET /api/document_types/': () =>
    page([
      {id: 1, name: 'Invoice'},
      {id: 2, name: 'Credit note'},
      {id: 3, name: 'E-invoice'},
    ]),
  'GET /api/custom_fields/': () =>
    page([
      {id: 10, name: 'Amount', data_type: 'monetary'},
      {id: 11, name: 'Odoo ID', data_type: 'integer'},
      {id: 12, name: 'E-invoice', data_type: 'documentlink'},
    ]),
  'GET /api/tags/': () =>
    page([
      {id: 20, name: 'example-co'},
      {id: 21, name: 'peppol'},
      {id: 22, name: 'paid'},
    ]),
  'GET /api/storage_paths/': () =>
    page([
      {id: 30, name: 'Example - Purchase'},
      {id: 31, name: 'Example - Sales'},
    ]),
  // Two pages, to check that every page is read.
  'GET /api/correspondents/': ({query}) =>
    query.get('page') === '1'
      ? page(
          [{id: 40, name: 'Exemple Fournisseur'}],
          `${HOST}/api/correspondents/?page=2`
        )
      : page([
          {id: 41, name: 'Client Fictif'},
          {id: 42, name: 'Autre'},
        ]),
}

test('schema resolves every configured name to its id', async () => {
  const {calls, fetch} = stub(SCHEMA_ROUTES)
  expect(await client(fetch).schema(config, configFile)).toEqual({
    documentTypes: {invoice: 1, creditNote: 2, eInvoice: 3},
    customFields: {odooId: 11, amount: 10, eInvoice: 12},
    tags: {company: 20, peppol: 21},
    storagePaths: {purchase: 30, sales: 31},
    correspondents: new Map([
      ['Exemple Fournisseur', 40],
      ['Client Fictif', 41],
      ['Autre', 42],
    ]),
  })
  for (const call of calls) {
    expect(call.method).toBe('GET')
    expect(call.headers).toEqual({
      Authorization: `Token ${TOKEN}`,
      Accept: 'application/json; version=10',
    })
  }
  // Never the API root, which answers 302 (T9).
  expect(calls.map((call) => call.path)).not.toContain('/api/')
})

test('schema reports every missing name and wrong field type, with the fix', async () => {
  const {fetch} = stub({
    ...SCHEMA_ROUTES,
    'GET /api/document_types/': () =>
      page([
        {id: 1, name: 'Invoice'},
        {id: 2, name: 'Credit note'},
      ]),
    'GET /api/custom_fields/': () =>
      page([
        {id: 10, name: 'Amount', data_type: 'monetary'},
        {id: 11, name: 'Odoo ID', data_type: 'string'},
      ]),
    'GET /api/correspondents/': () =>
      page([{id: 40, name: 'Exemple Fournisseur'}]),
  })
  await expect(client(fetch).schema(config, configFile)).rejects.toThrow(
    [
      `paperless has no document type "E-invoice"; create it in Paperless, or fix documentTypes.eInvoice in ${configFile}`,
      'paperless custom field "Odoo ID" is string; it must be integer',
      `paperless has no custom field "E-invoice"; create it in Paperless, or fix customFields.eInvoice in ${configFile}`,
      `paperless has no correspondent "Client Fictif"; create it in Paperless, or fix correspondents in ${configFile}`,
    ].join('\n')
  )
})

const DOC = {
  id: 100,
  title: 'F-2026-0042',
  correspondent: 40,
  document_type: 1,
  storage_path: null,
  tags: [20],
  created: '2026-03-02',
  custom_fields: [{field: 10, value: 'EUR1021.00'}],
}
const PARSED: PaperlessDocument = {
  id: 100,
  title: 'F-2026-0042',
  correspondent: 40,
  documentType: 1,
  storagePath: undefined,
  tags: [20],
  created: '2026-03-02',
  customFields: [{field: 10, value: 'EUR1021.00'}],
  content: undefined,
}

test('documents are looked up by Odoo ID and by checksum', async () => {
  const {calls, fetch} = stub({'GET /api/documents/': () => page([DOC])})
  const paperless = client(fetch)
  expect(await paperless.byOdooId(11, 7)).toEqual([PARSED])
  expect(await paperless.byChecksum('ab'.repeat(32))).toEqual([PARSED])
  const [byId, byChecksum] = calls
  expect(JSON.parse(byId?.query.get('custom_field_query') ?? '')).toEqual([
    11,
    'exact',
    7,
  ])
  expect(byChecksum?.query.get('checksum__iexact')).toBe('ab'.repeat(32))
  for (const call of calls) {
    expect(call.query.get('fields')?.split(',')).not.toContain('content')
  }
})

test('the missing targets of a document link take two lookups, whatever their number (T13)', async () => {
  const {calls, fetch} = stub({
    'GET /api/documents/': (call) =>
      call.query.has('id__in')
        ? page([{id: 101}])
        : page([
            {...DOC, id: 101, custom_fields: [{field: 12, value: [102]}]},
            {...DOC, id: 103, custom_fields: [{field: 12, value: [101, 104]}]},
            {...DOC, id: 105, custom_fields: [{field: 12, value: null}]},
          ]),
  })
  expect(await client(fetch).missingLinkTargets(12)).toEqual(
    new Set([102, 104])
  )
  const [linking, existing] = calls
  expect(JSON.parse(linking?.query.get('custom_field_query') ?? '')).toEqual([
    12,
    'exists',
    true,
  ])
  expect(existing?.query.get('id__in')?.split(',').map(Number).sort()).toEqual([
    101, 102, 104,
  ])
  expect(calls).toHaveLength(2)

  // No link at all: nothing to look up.
  const none = stub({'GET /api/documents/': () => page([DOC])})
  expect(await client(none.fetch).missingLinkTargets(12)).toEqual(new Set())
  expect(none.calls).toHaveLength(1)
})

test('candidates are a correspondent’s documents of the types, with their text', async () => {
  const {calls, fetch} = stub({
    'GET /api/documents/': () =>
      page([
        {
          ...DOC,
          created: '2026-03-02T00:00:00+01:00',
          content: 'Facture F 2026/0042',
        },
      ]),
  })
  const paperless = client(fetch)
  expect(
    await paperless.candidates({
      correspondent: 40,
      types: [1, 2],
      contains: '0042',
    })
  ).toEqual([{...PARSED, content: 'Facture F 2026/0042'}])
  const [call] = calls
  expect(call?.query.get('correspondent__id')).toBe('40')
  expect(call?.query.get('document_type__id__in')).toBe('1,2')
  expect(call?.query.get('content__icontains')).toBe('0042')
  expect(call?.query.get('fields')?.split(',')).toContain('content')

  await paperless.candidates({correspondent: 40, types: [1]})
  expect(calls[1]?.query.has('content__icontains')).toBe(false)
})

const UPLOAD = {
  file: {name: 'F-2026-0042.pdf', bytes: Buffer.from('%PDF-1.7 synthetic')},
  title: 'F-2026-0042',
  created: '2026-03-02',
  correspondent: 40,
  documentType: 1,
  storagePath: 30,
  tags: [20, 21],
  customFields: new Map<number, unknown>([
    [11, 7],
    [10, 'EUR1021.00'],
  ]),
}

test('upload sends the file and its metadata, then waits for the document id (T7)', async () => {
  let polls = 0
  const {calls, fetch} = stub({
    'POST /api/documents/post_document/': () => 'task-uuid-1',
    'PATCH /api/documents/123/': () => DOC,
    'GET /api/tasks/': () => {
      polls++
      // Not listed yet, then pending, then started: all waited for.
      if (polls === 1) return []
      return polls < 4
        ? [{status: polls === 2 ? 'pending' : 'started'}]
        : [
            {
              status: 'success',
              result: 'Success',
              result_data: {document_id: 123},
            },
          ]
    },
  })
  expect(await client(fetch).upload(UPLOAD)).toBe(123)
  const [post, ...rest] = calls
  const tasks = rest.slice(0, -1)
  // Consuming adds the inbox tags; the tags asked are set again (T12).
  const retag = rest.at(-1)
  expect(retag?.method).toBe('PATCH')
  expect(retag?.path).toBe('/api/documents/123/')
  expect(JSON.parse(retag?.body as string)).toEqual({tags: [20, 21]})
  const form = post?.body as FormData
  const file = form.get('document') as File
  expect(file.name).toBe('F-2026-0042.pdf')
  expect(Buffer.from(await file.arrayBuffer()).equals(UPLOAD.file.bytes)).toBe(
    true
  )
  expect(form.get('title')).toBe('F-2026-0042')
  expect(form.get('created')).toBe('2026-03-02')
  expect(form.get('correspondent')).toBe('40')
  expect(form.get('document_type')).toBe('1')
  expect(form.get('storage_path')).toBe('30')
  expect(form.getAll('tags')).toEqual(['20', '21'])
  expect(JSON.parse(form.get('custom_fields') as string)).toEqual({
    '11': 7,
    '10': 'EUR1021.00',
  })
  // The browser sets the multipart boundary; no JSON content type here.
  expect(post?.headers['Content-Type']).toBeUndefined()
  expect(tasks).toHaveLength(4)
  for (const task of tasks)
    expect(task.query.get('task_id')).toBe('task-uuid-1')
})

test('an upload that fails says so at once, and one that never finishes after the timeout', async () => {
  const failing = stub({
    'POST /api/documents/post_document/': () => 'task-uuid-2',
    'GET /api/tasks/': () => [{status: 'failure', result: 'Not a PDF'}],
  })
  await expect(client(failing.fetch).upload(UPLOAD)).rejects.toThrow(
    'paperless could not consume F-2026-0042.pdf: Not a PDF'
  )
  // At once, without waiting for the timeout.
  expect(
    failing.calls.filter((call) => call.path === '/api/tasks/')
  ).toHaveLength(1)

  const slow = stub({
    'POST /api/documents/post_document/': () => 'task-uuid-3',
    'GET /api/tasks/': () => [{status: 'started'}],
  })
  await expect(client(slow.fetch).upload(UPLOAD)).rejects.toThrow(
    'paperless has not consumed F-2026-0042.pdf after 3 s; look at task task-uuid-3 in Paperless'
  )
  // At 0, 1, 2 and 3 seconds.
  expect(slow.calls.filter((call) => call.path === '/api/tasks/')).toHaveLength(
    4
  )
})

test('a task status this client does not know fails at once, naming it', async () => {
  // Upper case, as an older guess of the API expected.
  const unknown = stub({
    'POST /api/documents/post_document/': () => 'task-uuid-4',
    'GET /api/tasks/': () => [
      {status: 'SUCCESS', result_data: {document_id: 5}},
    ],
  })
  await expect(client(unknown.fetch).upload(UPLOAD)).rejects.toThrow(
    'paperless task task-uuid-4 for F-2026-0042.pdf has status "SUCCESS", which this client does not know; look at it in Paperless'
  )
  expect(
    unknown.calls.filter((call) => call.path === '/api/tasks/')
  ).toHaveLength(1)
})

test('update merges the custom fields and sends the whole list (T8)', async () => {
  const {calls, fetch} = stub({'PATCH /api/documents/100/': () => DOC})
  const document = {
    ...PARSED,
    customFields: [
      {field: 10, value: 'EUR1021.00'},
      {field: 99, value: 'set by hand'},
    ],
  }
  await client(fetch).update(document, {
    storagePath: 30,
    customFields: new Map<number, unknown>([
      [11, 7],
      [10, null],
    ]),
  })
  const [patch] = calls
  expect(patch?.headers['Content-Type']).toBe('application/json')
  expect(JSON.parse(patch?.body as string)).toEqual({
    storage_path: 30,
    custom_fields: [
      {field: 10, value: null},
      {field: 99, value: 'set by hand'},
      {field: 11, value: 7},
    ],
  })
})

test('update leaves out what it is not asked to change', async () => {
  const {calls, fetch} = stub({'PATCH /api/documents/100/': () => DOC})
  const paperless = client(fetch)
  await paperless.update(PARSED, {title: 'F-2026-0042', tags: [20, 21]})
  expect(JSON.parse(calls[0]?.body as string)).toEqual({
    title: 'F-2026-0042',
    tags: [20, 21],
  })
  await paperless.update(PARSED, {})
  expect(calls).toHaveLength(1)
})

test('a refused token, a missing permission and an error each say what to do', async () => {
  const answer = (response: Response) =>
    stub({'GET /api/documents/': () => response}).fetch
  await expect(
    client(answer(new Response('{}', {status: 401}))).byOdooId(11, 7)
  ).rejects.toThrow(
    'paperless refused PAPERLESS_TOKEN; make a new token in Paperless, under My Profile > API Auth Token'
  )
  await expect(
    client(answer(new Response('{}', {status: 403}))).byOdooId(11, 7)
  ).rejects.toThrow(
    'paperless does not let the user of PAPERLESS_TOKEN GET /api/documents/; give that user the permission in Paperless'
  )
  await expect(
    client(
      answer(Response.json({detail: 'bad query'}, {status: 400}))
    ).byOdooId(11, 7)
  ).rejects.toThrow(
    'paperless: GET /api/documents/ failed with 400: {"detail":"bad query"}'
  )
})
