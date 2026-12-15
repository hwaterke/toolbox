import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {afterEach, beforeEach, expect, test} from 'vitest'
import {main, type Context} from '../src/cli.ts'
import {apiPath} from '../src/api.ts'

// Synthetic host, token and names: nothing here is a real archive.
const HOST = 'http://paperless.example.org:8000'
const TOKEN = 'token-for-tests'

interface Doc {
  id: number
  title: string
  created: string
  correspondent: number | null
  document_type: number | null
  storage_path: number | null
  tags: number[]
  custom_fields: {field: number; value: unknown}[]
  content: string
}

const TAXONOMY = {
  tags: [
    {id: 1, name: 'inbox', is_inbox_tag: true, document_count: 1},
    {id: 2, name: 'paid', document_count: 0},
    {id: 3, name: 'Home', document_count: 0},
  ],
  correspondents: [{id: 10, name: 'Acme Energy', document_count: 1}],
  document_types: [
    {id: 20, name: 'Invoice', document_count: 1},
    {id: 21, name: 'Contract', document_count: 0},
  ],
  storage_paths: [
    {id: 30, name: 'Private - Other', path: 'private/{{ title }}'},
  ],
  custom_fields: [
    {id: 40, name: 'Amount', data_type: 'monetary'},
    {id: 41, name: 'Ledger ID', data_type: 'integer'},
  ],
}

interface Call {
  method: string
  path: string
  query: URLSearchParams
  body: RequestInit['body']
  headers: Record<string, string>
}

/** An in-memory Paperless that answers the calls the CLI makes. */
function fakePaperless(docs: Doc[]) {
  const calls: Call[] = []
  const page = (results: unknown[]) => ({
    count: results.length,
    next: null,
    previous: null,
    results,
  })
  const fetch = async (url: string, init: RequestInit) => {
    const parsed = new URL(url)
    const call: Call = {
      method: init.method ?? 'GET',
      path: parsed.pathname,
      query: parsed.searchParams,
      body: init.body,
      headers: init.headers as Record<string, string>,
    }
    calls.push(call)
    expect(call.headers['Authorization']).toBe(`Token ${TOKEN}`)
    const key = `${call.method} ${call.path}`
    const list =
      /^GET \/api\/(tags|correspondents|document_types|storage_paths|custom_fields)\/$/.exec(
        key
      )
    if (list?.[1] !== undefined) {
      return Response.json(page(TAXONOMY[list[1] as keyof typeof TAXONOMY]))
    }
    const one = /^(GET|PATCH) \/api\/documents\/(\d+)\/$/.exec(key)
    if (one !== null) {
      const doc = docs.find((d) => d.id === Number(one[2]))
      if (doc === undefined) {
        return Response.json({detail: 'Not found.'}, {status: 404})
      }
      if (one[1] === 'PATCH') {
        Object.assign(doc, JSON.parse(call.body as string))
      }
      return Response.json(doc)
    }
    if (key === 'GET /api/documents/') {
      const checksum = call.query.get('checksum__iexact')
      if (checksum !== null) return Response.json(page([]))
      return Response.json(
        page(docs.map((doc) => ({...doc, content: undefined})))
      )
    }
    if (key === 'POST /api/documents/post_document/') {
      return Response.json('task-1')
    }
    if (key === 'GET /api/tasks/') {
      docs.push({
        id: 99,
        title: 'scan',
        created: '2026-01-05',
        correspondent: null,
        document_type: null,
        storage_path: null,
        tags: [1],
        custom_fields: [],
        content: '',
      })
      return Response.json([
        {status: 'success', result_data: {document_id: 99}},
      ])
    }
    throw new Error(`unexpected ${key}`)
  }
  return {calls, fetch: fetch as unknown as typeof globalThis.fetch}
}

function newDocs(): Doc[] {
  return [
    {
      id: 7,
      title: 'Energy bill',
      created: '2026-03-02',
      correspondent: 10,
      document_type: 20,
      storage_path: null,
      tags: [1],
      custom_fields: [{field: 40, value: 'EUR12.00'}],
      content: 'a'.repeat(25),
    },
    {
      id: 8,
      title: 'Synced bill',
      created: '2026-03-03',
      correspondent: 10,
      document_type: 20,
      storage_path: null,
      tags: [],
      custom_fields: [
        {field: 41, value: 1234},
        {field: 40, value: 'EUR50.00'},
      ],
      content: '',
    },
  ]
}

let dir = ''
let out = ''
let err = ''
let context: Context
let docs: Doc[]
let fake: ReturnType<typeof fakePaperless>

beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'paperless-cli-'))
  const configFile = nodePath.join(dir, 'config.yaml')
  await writeFile(
    configFile,
    `url: ${HOST}/\nprotect:\n  - when: Ledger ID\n    fields: [Ledger ID, Amount]\n`
  )
  docs = newDocs()
  fake = fakePaperless(docs)
  out = ''
  err = ''
  context = {
    configFile,
    stateDir: nodePath.join(dir, 'state'),
    cacheDir: nodePath.join(dir, 'cache'),
    token: async () => TOKEN,
    fetch: fake.fetch,
    now: () => new Date('2026-12-15T10:00:00Z'),
    out: (text) => {
      out += text
    },
    err: (text) => {
      err += text
    },
  }
})
afterEach(async () => {
  await rm(dir, {recursive: true, force: true})
})

const json = () => JSON.parse(out) as Record<string, unknown>
const writes = () => fake.calls.filter((call) => call.method !== 'GET')

async function plan(changes: unknown[]): Promise<string> {
  const file = nodePath.join(dir, 'plan.json')
  await writeFile(file, JSON.stringify({description: 'test', changes}))
  return file
}

test('apiPath accepts paths with or without /api/ and keeps the query', () => {
  expect(apiPath('tags')).toBe('/api/tags/')
  expect(apiPath('/api/documents/12')).toBe('/api/documents/12/')
  expect(apiPath('documents/?page_size=2&query=a?b')).toBe(
    '/api/documents/?page_size=2&query=a?b'
  )
})

test('doc prints names and one slice of the text with the next offset', async () => {
  expect(
    await main(
      ['doc', '7', '--content', '--max-chars', '10', '--offset', '20'],
      context
    )
  ).toBe(0)
  expect(json()).toMatchObject({
    id: 7,
    correspondent: 'Acme Energy',
    document_type: 'Invoice',
    tags: ['inbox'],
    custom_fields: {Amount: 'EUR12.00'},
    content_length: 25,
    content_offset: 20,
    next_offset: null,
    content: 'aaaaa',
  })
})

test('apply --dry-run prints the changes in names and writes nothing', async () => {
  const file = await plan([
    {
      id: 7,
      document_type: 'Contract',
      remove_tags: ['inbox'],
      add_tags: ['Home'],
    },
  ])
  expect(await main(['apply', file, '--dry-run'], context)).toBe(0)
  expect(json()['documents']).toEqual([
    {
      id: 7,
      title: 'Energy bill',
      changes: {
        document_type: {from: 'Invoice', to: 'Contract'},
        tags: {from: ['inbox'], to: ['Home']},
      },
    },
  ])
  expect(writes()).toEqual([])
})

test('apply refuses the whole plan when a name is unknown', async () => {
  const file = await plan([
    {id: 7, title: 'New title'},
    {id: 7, add_tags: ['nope']},
  ])
  expect(await main(['apply', file], context)).toBe(1)
  expect(err).toContain('document 7 is in the plan twice')
  const other = await plan([
    {id: 7, add_tags: ['nope'], correspondent: 'Nobody'},
  ])
  expect(await main(['apply', other], context)).toBe(1)
  expect(err).toContain('paperless has no tag "nope"')
  expect(err).toContain('paperless has no correspondent "Nobody"')
  expect(writes()).toEqual([])
})

test('apply merges custom fields and sends only what changes', async () => {
  const file = await plan([
    {id: 7, title: 'Energy bill', custom_fields: {'Ledger ID': 5}},
  ])
  expect(await main(['apply', file], context)).toBe(0)
  const [patch] = writes()
  expect(JSON.parse(patch?.body as string)).toEqual({
    custom_fields: [
      {field: 40, value: 'EUR12.00'},
      {field: 41, value: 5},
    ],
  })
})

test('apply keeps protected fields of synced documents', async () => {
  const file = await plan([{id: 8, custom_fields: {Amount: 'EUR60.00'}}])
  expect(await main(['apply', file], context)).toBe(1)
  expect(err).toContain('document 8: "Amount" is owned by another tool')
  // Other fields of the same document may change.
  const allowed = await plan([
    {id: 8, title: 'Better title', add_tags: ['paid']},
  ])
  expect(await main(['apply', allowed], context)).toBe(0)
  expect(docs[1]?.title).toBe('Better title')
})

test('undo puts the old values back, and refuses a drifted document', async () => {
  const file = await plan([
    {id: 7, title: 'Renamed', remove_tags: ['inbox']},
    {id: 8, add_tags: ['Home']},
  ])
  expect(await main(['apply', file], context)).toBe(0)
  const batch = String(json()['batch'])
  expect(docs[0]).toMatchObject({title: 'Renamed', tags: []})
  // Someone changes document 8's tags after the batch.
  docs[1]!.tags = [2]

  out = ''
  expect(await main(['undo', batch], context)).toBe(0)
  expect(docs[0]).toMatchObject({title: 'Energy bill', tags: [1]})
  expect(docs[1]?.tags).toEqual([2])
  expect(json()['documents']).toMatchObject([
    {id: 7, status: 'applied'},
    {id: 8, status: 'drifted'},
  ])

  const saved = JSON.parse(
    await readFile(
      nodePath.join(dir, 'state', 'batches', `${batch}.json`),
      'utf8'
    )
  ) as Record<string, unknown>
  expect(saved['undone_by']).toBeDefined()
  expect(await main(['undo', batch], context)).toBe(1)
  expect(err).toContain('already undone')

  out = ''
  expect(await main(['batches'], context)).toBe(0)
  expect(JSON.parse(out)).toHaveLength(2)
})

test('upload sets the tags again after consume, so no inbox tag stays', async () => {
  const file = nodePath.join(dir, 'scan.pdf')
  await writeFile(file, '%PDF-1.4 test')
  expect(
    await main(
      [
        'upload',
        file,
        '--title',
        'Scan',
        '--tag',
        'Home',
        '--field',
        'Amount=EUR3.00',
      ],
      context
    )
  ).toBe(0)
  const post = fake.calls.find((call) => call.path.endsWith('/post_document/'))
  const form = post?.body as FormData
  expect(form.get('title')).toBe('Scan')
  expect(form.getAll('tags')).toEqual(['3'])
  expect(form.get('custom_fields')).toBe('{"40":"EUR3.00"}')
  expect(json()).toMatchObject({id: 99, tags: ['Home']})
})

test('upload checks every name before it sends anything', async () => {
  const file = nodePath.join(dir, 'scan.pdf')
  await writeFile(file, '%PDF-1.4 test')
  expect(
    await main(
      ['upload', file, '--type', 'Receipt', '--field', 'Colour=red'],
      context
    )
  ).toBe(1)
  expect(err).toContain('paperless has no document type "Receipt"')
  expect(err).toContain('paperless has no custom field "Colour"')
  expect(writes()).toEqual([])
})

test('a missing document is reported with the API answer', async () => {
  expect(await main(['api', 'GET', 'documents/5'], context)).toBe(1)
  expect(err).toBe(
    'paperless: GET /api/documents/5/ failed with 404: {"detail":"Not found."}\n'
  )
})

test('an unknown command prints the overview and fails', async () => {
  expect(await main(['frobnicate'], context)).toBe(1)
  expect(err).toContain('usage: paperless <command>')
})
