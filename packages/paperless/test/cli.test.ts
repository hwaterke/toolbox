import {mkdtemp, rm, writeFile} from 'node:fs/promises'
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
  owner?: number
}

const TAXONOMY = {
  tags: [
    {id: 1, name: 'inbox', is_inbox_tag: true, document_count: 1},
    {id: 2, name: 'paid', document_count: 0},
    {id: 3, name: 'Home', document_count: 0},
    // A name made of digits, which is not the id 2.
    {id: 4, name: '2', document_count: 0},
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
    {id: 42, name: 'Note', data_type: 'string'},
  ],
}

interface Call {
  method: string
  path: string
  query: URLSearchParams
  body: RequestInit['body']
  headers: Record<string, string>
}

/**
 * An in-memory Paperless that answers the calls the CLI makes. Like the real
 * one, it may answer custom fields in another order than it got them: here,
 * highest field id first. A document titled "locked" refuses every PATCH.
 */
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
        if (doc.title === 'locked') {
          return Response.json({detail: 'locked'}, {status: 400})
        }
        Object.assign(doc, JSON.parse(call.body as string))
        doc.custom_fields.sort((a, b) => b.field - a.field)
      }
      return Response.json(doc)
    }
    if (key === 'GET /api/documents/') {
      if (call.query.get('checksum__iexact') !== null) {
        return Response.json(page([]))
      }
      return Response.json(page(docs))
    }
    if (key === 'GET /api/users/') {
      return Response.json(page([{id: 3, username: 'owner'}]))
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
        owner: 5,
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
    {
      id: 9,
      title: 'locked',
      created: '2026-03-04',
      correspondent: null,
      document_type: null,
      storage_path: null,
      tags: [],
      custom_fields: [],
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
    `url: ${HOST}/\nowner: owner\nprotect:\n  - when: Ledger ID\n    fields: [Ledger ID, Amount]\n`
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
const doc = (id: number) => docs.find((d) => d.id === id)!

/** Runs a command with fresh output, and returns its exit code. */
async function run(...argv: string[]): Promise<number> {
  out = ''
  err = ''
  return main(argv, context)
}

async function plan(changes: unknown[]): Promise<string> {
  const file = nodePath.join(dir, 'plan.json')
  await writeFile(file, JSON.stringify({description: 'test', changes}))
  return file
}

test('apiPath accepts paths with or without /api/, keeps the query, refuses ..', () => {
  expect(apiPath('tags')).toBe('/api/tags/')
  expect(apiPath('/api/documents/12')).toBe('/api/documents/12/')
  expect(apiPath('documents/?page_size=2&query=a?b')).toBe(
    '/api/documents/?page_size=2&query=a?b'
  )
  expect(() => apiPath('../admin/')).toThrow('the CLI reaches /api/ only')
})

test('doc prints names and one slice of the text with the next offset', async () => {
  expect(
    await run('doc', '7', '--content', '--max-chars', '10', '--offset', '20')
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

test('api leaves document text out unless asked', async () => {
  expect(await run('api', 'GET', 'documents/7')).toBe(0)
  expect(json()['content']).toBe(
    '[25 characters left out; paperless doc 7 --content reads them]'
  )
  expect(await run('api', 'GET', 'documents/', '--all')).toBe(0)
  expect(JSON.stringify(JSON.parse(out))).not.toContain('aaaaa')
  expect(await run('api', 'GET', 'documents/7', '--with-content')).toBe(0)
  expect(json()['content']).toBe('a'.repeat(25))
})

test('apply --dry-run prints the changes in names and writes nothing', async () => {
  const file = await plan([
    {
      id: 7,
      document_type: 'Contract',
      remove_tags: ['inbox'],
      add_tags: ['Home', '2', 2],
    },
  ])
  expect(await run('apply', '--dry-run', file)).toBe(0)
  expect(json()['documents']).toEqual([
    {
      id: 7,
      title: 'Energy bill',
      changes: {
        document_type: {from: 'Invoice', to: 'Contract'},
        // "2" is the tag named 2; the number 2 is the tag with id 2.
        tags: {from: ['inbox'], to: ['paid', 'Home', '2']},
      },
    },
  ])
  expect(writes()).toEqual([])
})

test('apply refuses the whole plan on a wrong name or value', async () => {
  const twice = await plan([
    {id: 7, title: 'New title'},
    {id: 7, add_tags: ['nope']},
  ])
  expect(await run('apply', twice)).toBe(1)
  expect(err).toContain('document 7 is in the plan twice')
  const bad = await plan([
    {id: 7, add_tags: ['nope'], correspondent: 'Nobody'},
    {id: 8, title: 'x'.repeat(129)},
    {id: 9, custom_fields: {Amount: 'twelve euros', Note: 5}},
  ])
  expect(await run('apply', bad)).toBe(1)
  expect(err).toContain('paperless has no tag "nope"')
  expect(err).toContain('paperless has no correspondent "Nobody"')
  expect(err).toContain('document 8: the title is longer than 128 characters')
  expect(err).toContain(
    'document 9: "Amount" is a monetary field and takes an amount like EUR12.50'
  )
  expect(writes()).toEqual([])
})

test('apply merges custom fields and sends only what changes', async () => {
  const file = await plan([
    {id: 7, title: 'Energy bill', custom_fields: {Note: 12}},
  ])
  expect(await run('apply', file)).toBe(0)
  const [patch] = writes()
  expect(JSON.parse(patch?.body as string)).toEqual({
    custom_fields: [
      {field: 40, value: 'EUR12.00'},
      {field: 42, value: '12'},
    ],
  })
})

test('apply never writes a protect rule’s "when" field, nor its fields once set', async () => {
  const link = await plan([{id: 7, custom_fields: {'Ledger ID': 5}}])
  expect(await run('apply', link)).toBe(1)
  expect(err).toContain('"Ledger ID" is set by another tool only')
  const owned = await plan([{id: 8, custom_fields: {Amount: 'EUR60.00'}}])
  expect(await run('apply', owned)).toBe(1)
  expect(err).toContain('document 8: "Amount" is owned by another tool')
  // Other fields of the same document may change.
  const allowed = await plan([
    {id: 8, title: 'Better title', add_tags: ['paid']},
  ])
  expect(await run('apply', allowed)).toBe(0)
  expect(doc(8).title).toBe('Better title')
})

test('apply reports a failed write, keeps going, and exits 1', async () => {
  const file = await plan([
    {id: 9, title: 'Renamed'},
    {id: 7, title: 'Renamed too'},
  ])
  expect(await run('apply', file)).toBe(1)
  expect(json()).toMatchObject({
    ok: false,
    failed: 1,
    documents: [
      {id: 9, status: 'failed'},
      {id: 7, status: 'applied'},
    ],
  })
  expect(doc(7).title).toBe('Renamed too')
})

test('undo reverses field by field and keeps later changes to other tags', async () => {
  const file = await plan([{id: 7, remove_tags: ['inbox']}])
  expect(await run('apply', file)).toBe(0)
  const batch = String(json()['batch'])
  doc(7).tags = [2] // someone adds "paid" after the batch
  expect(await run('undo', batch)).toBe(0)
  expect(doc(7).tags).toEqual([1, 2])
})

test('undo is not fooled by the order the server lists custom fields in', async () => {
  const file = await plan([{id: 7, custom_fields: {Note: 'hello'}}])
  expect(await run('apply', file)).toBe(0)
  const batch = String(json()['batch'])
  // The fake answers the fields highest id first: [Note, Amount].
  expect(doc(7).custom_fields.map((f) => f.field)).toEqual([42, 40])
  expect(await run('undo', batch)).toBe(0)
  expect(doc(7).custom_fields).toEqual([{field: 40, value: 'EUR12.00'}])
})

test('undo leaves drift alone, exits 1, and can be run again to finish', async () => {
  const file = await plan([
    {id: 7, title: 'Renamed'},
    {id: 8, title: 'Renamed 8'},
  ])
  expect(await run('apply', file)).toBe(0)
  const batch = String(json()['batch'])
  doc(8).title = 'Changed by hand'

  expect(await run('undo', batch)).toBe(1)
  expect(json()).toMatchObject({
    ok: false,
    documents: [
      {id: 7, status: 'applied'},
      {id: 8, status: 'drifted'},
    ],
  })
  expect(doc(7).title).toBe('Energy bill')
  expect(doc(8).title).toBe('Changed by hand')

  expect(await run('undo', batch, '--force')).toBe(0)
  expect(json()['documents']).toMatchObject([{id: 8, status: 'applied'}])
  expect(doc(8).title).toBe('Synced bill')

  expect(await run('undo', batch)).toBe(1)
  expect(err).toContain('has nothing left to undo')

  expect(await run('batches')).toBe(0)
  expect(JSON.parse(out)).toHaveLength(3)
})

test('undo --force never wipes the fields a protect rule owns', async () => {
  const file = await plan([{id: 7, custom_fields: {Amount: 'EUR20.00'}}])
  expect(await run('apply', file)).toBe(0)
  const batch = String(json()['batch'])
  // The other tool links the document after the batch.
  doc(7).custom_fields.push({field: 41, value: 77})

  expect(await run('undo', batch, '--force')).toBe(1)
  expect(json()['documents']).toMatchObject([{id: 7, status: 'refused'}])
  expect(doc(7).custom_fields).toContainEqual({field: 41, value: 77})
  expect(doc(7).custom_fields).toContainEqual({field: 40, value: 'EUR20.00'})
})

test('upload sets tags and owner again after consume, and types its fields', async () => {
  const file = nodePath.join(dir, 'scan.pdf')
  await writeFile(file, '%PDF-1.4 test')
  expect(
    await run(
      'upload',
      file,
      '--title',
      'Scan',
      '--tag',
      'Home',
      '--field',
      'Amount=EUR3.00',
      '--field',
      'Note=0012'
    )
  ).toBe(0)
  const post = fake.calls.find((call) => call.path.endsWith('/post_document/'))
  const form = post?.body as FormData
  expect(form.get('title')).toBe('Scan')
  expect(form.getAll('tags')).toEqual(['3'])
  expect(form.get('custom_fields')).toBe('{"40":"EUR3.00","42":"0012"}')
  const patch = writes().find((call) => call.method === 'PATCH')
  expect(JSON.parse(patch?.body as string)).toEqual({tags: [3], owner: 3})
  expect(json()).toMatchObject({id: 99, tags: ['Home']})
})

test('upload checks every name and value before it sends anything', async () => {
  const file = nodePath.join(dir, 'scan.pdf')
  await writeFile(file, '%PDF-1.4 test')
  expect(
    await run(
      'upload',
      file,
      '--type',
      'Receipt',
      '--field',
      'Colour=red',
      '--field',
      'Ledger ID=5',
      '--created',
      '15/12/2026'
    )
  ).toBe(1)
  expect(err).toContain('paperless has no document type "Receipt"')
  expect(err).toContain('paperless has no custom field "Colour"')
  expect(err).toContain('--field "Ledger ID": another tool sets this field')
  expect(err).toContain('--created takes a date like 2026-12-31')
  expect(writes()).toEqual([])
})

test('a missing document is reported with the API answer', async () => {
  expect(await run('api', 'GET', 'documents/5')).toBe(1)
  expect(err).toBe(
    'paperless: GET /api/documents/5/ failed with 404: {"detail":"Not found."}\n'
  )
})

test('an unknown command prints the overview and fails', async () => {
  expect(await run('frobnicate')).toBe(1)
  expect(err).toContain('usage: paperless <command>')
})
