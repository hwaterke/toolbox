import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {afterEach, beforeEach, expect, test} from 'vitest'
import {main, type Context} from '../src/cli.ts'

// Synthetic host, key and things: nothing here is a real inventory.
const HOST = 'http://homebox.example.org:7745'
const KEY = 'hb_key-for-tests'
const NIL = '00000000-0000-0000-0000-000000000000'
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const TYPES = [
  {id: uuid(901), name: 'global.item', isLocation: false},
  {id: uuid(902), name: 'global.location', isLocation: true},
  {
    id: uuid(903),
    name: 'Clothes',
    isLocation: false,
    defaultTemplateId: uuid(990),
  },
]
const TAGS = [
  {id: uuid(801), name: 'clothes', parentId: NIL},
  {id: uuid(802), name: 'jacket', parentId: uuid(801)},
  {id: uuid(803), name: 'winter', parentId: NIL},
]

interface Row {
  id: string
  assetId: string
  parentId: string | null
  entityTypeId: string
  tagIds: string[]
  fields: Record<string, unknown>[]
  attachments: {id: string; type: string; title: string; primary: boolean}[]
  name: string
  [key: string]: unknown
}

const BLANK = {
  description: '',
  quantity: 1,
  archived: false,
  insured: false,
  serialNumber: '',
  modelNumber: '',
  manufacturer: '',
  lifetimeWarranty: false,
  warrantyExpires: '',
  warrantyDetails: '',
  purchaseDate: '',
  purchaseFrom: '',
  purchasePrice: 0,
  soldDate: '',
  soldTo: '',
  soldPrice: 0,
  soldNotes: '',
  notes: '',
  syncChildEntityLocations: false,
}

/**
 * An in-memory Homebox that answers the calls the CLI makes. Like the real
 * one, an update replaces everything: what its body leaves out is erased.
 */
class FakeHomebox {
  rows: Row[] = []
  calls: string[] = []
  bodies: unknown[] = []
  /** A thing with this name refuses every update. */
  locked = ''

  row(name: string, type: string, parentId: string | null, more = {}): Row {
    const n = this.rows.length + 1
    const row: Row = {
      ...BLANK,
      id: uuid(n),
      assetId: `000-${String(n).padStart(3, '0')}`,
      name,
      entityTypeId: type,
      parentId,
      tagIds: [],
      fields: [],
      attachments: [],
      ...more,
    }
    this.rows.push(row)
    return row
  }

  find(name: string): Row {
    const row = this.rows.find((item) => item.name === name)
    if (row === undefined) throw new Error(`no ${name}`)
    return row
  }

  out(row: Row): unknown {
    const {parentId, entityTypeId, tagIds, ...rest} = row
    return {
      ...rest,
      parent: this.rows.find((item) => item.id === parentId),
      entityType: TYPES.find((type) => type.id === entityTypeId),
      tags: TAGS.filter((tag) => tagIds.includes(tag.id)),
      fields: row.fields.map((field, i) => ({...field, id: uuid(700 + i)})),
    }
  }

  tree(parentId: string | null): unknown[] {
    return this.rows
      .filter(
        (row) => row.parentId === parentId && row.entityTypeId === uuid(902)
      )
      .map(({id, name}) => ({id, name, children: this.tree(id)}))
  }

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const {pathname, searchParams} = new URL(url)
    const path = pathname.replace('/api/v1/', '')
    const method = init.method ?? 'GET'
    this.calls.push(`${method} ${path}`)
    if (
      (init.headers as Record<string, string>)['Authorization'] !==
      `Bearer ${KEY}`
    ) {
      return Response.json({error: 'unauthorized'}, {status: 401})
    }
    if (path === 'entity-types') return Response.json(TYPES)
    if (path === 'tags') return Response.json(TAGS)
    if (path === 'entities/tree') return Response.json(this.tree(null))
    if (path.startsWith('templates/')) {
      return Response.json({fields: [{name: 'Size'}, {name: 'Color'}]})
    }
    if (path.startsWith('assets/')) {
      return Response.json({
        items: this.rows.filter((row) => path.endsWith(row.assetId)),
      })
    }
    const body =
      typeof init.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {}
    if (path === 'entities' && method === 'POST') {
      return Response.json(
        this.out(
          this.row(
            body['name'] as string,
            body['entityTypeId'] as string,
            body['parentId'] as string | null,
            body
          )
        ),
        {status: 201}
      )
    }
    if (path === 'entities') {
      const types = searchParams.getAll('entityTypeIds')
      const parents = searchParams.getAll('parentIds')
      const tags = searchParams.getAll('tags')
      const items = this.rows.filter(
        (row) =>
          types.includes(row.entityTypeId) &&
          (parents.length === 0 || parents.includes(row.parentId ?? '')) &&
          tags.every((tag) => row.tagIds.includes(tag)) &&
          (searchParams.get('includeArchived') === 'true' ||
            row['archived'] === false) &&
          row.name.toLowerCase().includes(searchParams.get('q') ?? '')
      )
      return Response.json({
        total: items.length,
        items: items.map((row) => this.out(row)),
      })
    }
    const [, id, part, file] = path.split('/')
    const row = this.rows.find((item) => item.id === id)
    if (row === undefined) return Response.json({}, {status: 404})
    if (part === 'attachments' && method === 'POST') {
      const form = init.body as FormData
      row.attachments.push({
        id: uuid(600 + row.attachments.length),
        type: form.get('type') as string,
        title: form.get('name') as string,
        primary: form.get('primary') === 'true',
      })
      return Response.json(this.out(row), {status: 201})
    }
    if (part === 'attachments' && method === 'GET') {
      return new Response('photo bytes')
    }
    if (part === 'attachments') {
      row.attachments = row.attachments.filter((item) => item.id !== file)
      return new Response(null, {status: 204})
    }
    if (method === 'DELETE') {
      this.rows = this.rows.filter((item) => item !== row)
      return new Response(null, {status: 204})
    }
    if (method === 'PUT') {
      if (row.name === this.locked) {
        return Response.json({error: 'locked'}, {status: 500})
      }
      this.bodies.push(body)
      Object.assign(row, BLANK, {fields: [], tagIds: []}, body)
    }
    return Response.json(this.out(row))
  }
}

let dir: string
let homebox: FakeHomebox
let out: string
let err: string
let key: string

beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'homebox-test-'))
  await writeFile(nodePath.join(dir, 'config.yaml'), `url: ${HOST}/\n`)
  await writeFile(nodePath.join(dir, 'front.heic'), 'front')
  await writeFile(nodePath.join(dir, 'label.heic'), 'label')
  key = KEY
  homebox = new FakeHomebox()
  const location = uuid(902)
  const flat = homebox.row('Flat', location, null)
  const bedroom = homebox.row('Bedroom', location, flat.id)
  homebox.row('Dressing', location, bedroom.id)
  const parents = homebox.row('Parents', location, null)
  homebox.row('Bedroom', location, parents.id)
  homebox.row('Parka', uuid(903), uuid(3), {
    tagIds: [uuid(802)],
    notes: 'A gift',
    serialNumber: 'S-1',
    purchasePrice: 80,
    fields: [
      {
        type: 'text',
        name: 'Size',
        textValue: 'L',
        numberValue: 0,
        booleanValue: false,
      },
    ],
  })
})

afterEach(() => rm(dir, {recursive: true, force: true}))

async function run(...argv: string[]): Promise<number> {
  out = ''
  err = ''
  const context: Context = {
    configFile: nodePath.join(dir, 'config.yaml'),
    stateDir: nodePath.join(dir, 'state'),
    key: async () => key,
    convert: async (file) => {
      if (file.includes('broken')) throw new Error('broken photo')
      return Buffer.from('webp')
    },
    fetch: homebox.fetch as unknown as typeof fetch,
    now: () => new Date('2026-01-02T03:04:05Z'),
    out: (text) => (out += text),
    err: (text) => (err += text),
  }
  return main(argv, context)
}

async function apply(things: unknown[], ...flags: string[]): Promise<number> {
  const file = nodePath.join(dir, 'plan.json')
  await writeFile(file, JSON.stringify({description: 'Test', things}))
  return run('apply', ...flags, file)
}

const answer = () => JSON.parse(out) as Record<string, any>

test('list prints types with their fields, and paths', async () => {
  expect(await run('list')).toBe(0)
  expect(answer()).toEqual({
    types: [
      {name: 'Item'},
      {name: 'Location'},
      {name: 'Clothes', fields: ['Size', 'Color']},
    ],
    tags: ['clothes', 'clothes > jacket', 'winter'],
    locations: [
      'Flat',
      'Flat > Bedroom',
      'Flat > Bedroom > Dressing',
      'Parents',
      'Parents > Bedroom',
    ],
  })
})

test('find finds locations too, and looks below a location', async () => {
  expect(await run('find', 'bed')).toBe(0)
  expect(answer()['total']).toBe(2)
  expect(await run('find', '--in', 'Flat', '--tag', 'jacket')).toBe(0)
  expect(answer()['things']).toEqual([
    {
      id: '000-006',
      name: 'Parka',
      type: 'Clothes',
      in: 'Flat > Bedroom > Dressing',
      tags: ['jacket'],
      url: `${HOST}/item/${uuid(6)}`,
    },
  ])
})

test('a name that fits two locations asks for more of the path', async () => {
  expect(await run('find', '--in', 'Bedroom')).toBe(1)
  expect(err).toContain('Flat > Bedroom, Parents > Bedroom')
  expect(await run('find', '--in', 'parents > bedroom')).toBe(0)
})

test('an edit keeps every value the plan does not name', async () => {
  const code = await apply([
    {id: '000-006', in: 'Parents > Bedroom', fields: {Color: 'Green'}},
  ])
  expect(code).toBe(0)
  expect(answer()['things'][0].changes).toEqual({
    in: ['Flat > Bedroom > Dressing', 'Parents > Bedroom'],
    'field Color': [null, 'Green'],
  })
  expect(homebox.find('Parka')).toMatchObject({
    parentId: uuid(5),
    notes: 'A gift',
    serialNumber: 'S-1',
    purchasePrice: 80,
    tagIds: [uuid(802)],
    fields: [
      {id: uuid(700), name: 'Size', textValue: 'L'},
      {name: 'Color', textValue: 'Green'},
    ],
  })
})

test('a plan adds a box, then a thing with photos in it', async () => {
  const code = await apply([
    {type: 'Location', name: 'Box 1', in: 'Parents'},
    {
      type: 'Clothes',
      name: 'Coat',
      in: 'Box 1',
      tags: ['jacket', 'winter'],
      fields: {Size: 'M'},
      purchase_date: '2025-03-02',
      photos: ['front.heic', 'label.heic'].map((f) => nodePath.join(dir, f)),
    },
  ])
  expect(err).toBe('')
  expect(code).toBe(0)
  const coat = homebox.find('Coat')
  expect(coat.parentId).toBe(homebox.find('Box 1').id)
  expect(coat['purchaseDate']).toBe('2025-03-02')
  expect(coat.assetId).toBe('000-008')
  expect(coat.attachments.map(({title, primary}) => [title, primary])).toEqual([
    ['front.webp', true],
    ['label.webp', false],
  ])
})

test('a dry run writes nothing', async () => {
  const code = await apply(
    [{name: 'Lamp', in: 'Dressing', quantity: 2}],
    '--dry-run'
  )
  expect(code).toBe(0)
  expect(answer()['things']).toEqual([
    {
      name: 'Lamp',
      new: {
        name: 'Lamp',
        type: 'Item',
        in: 'Flat > Bedroom > Dressing',
        quantity: 2,
      },
    },
  ])
  expect(homebox.calls.every((call) => call.startsWith('GET '))).toBe(true)
  await expect(readdir(nodePath.join(dir, 'state'))).rejects.toThrow()
})

test.each([
  [{name: 'X', in: 'Nowhere'}, 'no location "Nowhere"'],
  [{name: 'X'}, 'say where it is'],
  [{name: 'X', in: null}, 'say where it is'],
  [{name: 'X', in: 'Dressing', tags: ['nope']}, 'no tag "nope"'],
  [{name: 'X', in: 'Dressing', type: 'nope'}, 'no type "nope"'],
  [{name: 'X', in: 'Dressing', photos: ['/nope.heic']}, 'there is no photo'],
  [{name: 'DRESSING', in: 'Flat > Bedroom', type: 'Location'}, 'already a'],
  [{id: '000-001', in: 'Dressing'}, 'inside itself'],
  [{id: '000-006', type: 'Location'}, 'cannot go from Clothes to Location'],
  [{id: '000-099', name: 'X'}, 'nothing has the id'],
])('one bad entry stops the whole plan: %j', async (entry, message) => {
  const code = await apply([{name: 'Good', in: 'Dressing'}, entry])
  expect(code).toBe(1)
  expect(err).toContain(message)
  expect(homebox.calls.every((call) => call.startsWith('GET '))).toBe(true)
})

test('an unknown key stops the plan', async () => {
  expect(await apply([{name: 'X', in: 'Dressing', colour: 'red'}])).toBe(1)
  expect(err).toContain('colour')
})

test('a failed write is reported, and the others still go on', async () => {
  homebox.locked = 'Parka'
  const code = await apply([
    {id: '000-006', notes: 'New'},
    {name: 'Lamp', in: 'Dressing'},
  ])
  expect(code).toBe(1)
  expect(answer()['things'].map((t: any) => t.status)).toEqual([
    'failed',
    'done',
  ])
})

test('a photo that cannot be converted leaves the thing untouched', async () => {
  await writeFile(nodePath.join(dir, 'broken.heic'), '')
  const photos = [nodePath.join(dir, 'broken.heic')]
  expect(await apply([{name: 'Lamp', in: 'Dressing', photos}])).toBe(1)
  expect(answer()['things'][0].error).toBe('broken photo')
  expect(homebox.rows).toHaveLength(6)
})

test('undo puts back what the batch changed, and keeps later changes', async () => {
  await apply([
    {
      id: '000-006',
      in: 'Parents',
      add_tags: ['winter'],
      fields: {Size: null, Color: 'Green'},
    },
  ])
  const {batch} = answer()
  await apply([{id: '000-006', notes: 'Later'}])
  expect(await run('undo', batch)).toBe(0)
  const parka = homebox.find('Parka')
  expect(parka).toMatchObject({
    parentId: uuid(3),
    notes: 'Later',
    tagIds: [uuid(802)],
  })
  expect(parka.fields).toHaveLength(1)
  expect(parka.fields[0]).toMatchObject({name: 'Size', textValue: 'L'})
})

test('undo leaves a value alone that was changed since', async () => {
  await apply([{id: '000-006', notes: 'One', in: 'Parents'}])
  const {batch} = answer()
  await apply([{id: '000-006', notes: 'Two'}])
  expect(await run('undo', batch)).toBe(1)
  expect(answer()['left'][0].status).toBe('changed since: notes')
  expect(homebox.find('Parka').parentId).toBe(uuid(4))
  expect(await run('undo', batch, '--force')).toBe(0)
  expect(homebox.find('Parka')['notes']).toBe('A gift')
})

test('undo does not delete what a batch added', async () => {
  await apply([{name: 'Lamp', in: 'Dressing'}])
  expect(await run('undo', answer()['batch'])).toBe(1)
  expect(homebox.find('Lamp')).toBeDefined()
})

test('delete refuses what holds something, archived or not', async () => {
  homebox.find('Parka')['archived'] = true
  expect(await run('delete', '000-003')).toBe(1)
  expect(err).toContain('Dressing is not empty')
  expect(homebox.rows).toHaveLength(6)
})

test('delete saves the record and the photos first', async () => {
  const photos = [nodePath.join(dir, 'front.heic')]
  await apply([{id: '000-006', photos}])
  expect(await run('delete', `${HOST}/item/${uuid(6)}`)).toBe(0)
  expect(homebox.rows).toHaveLength(5)
  const saved = answer()['saved_in'] as string
  expect(await readFile(nodePath.join(saved, '1-front.webp'), 'utf8')).toBe(
    'photo bytes'
  )
  expect(await readFile(nodePath.join(saved, 'thing.json'), 'utf8')).toContain(
    'A gift'
  )
})

test('delete --photo takes off one photo only', async () => {
  const photos = ['front.heic', 'label.heic'].map((f) => nodePath.join(dir, f))
  await apply([{id: '000-006', photos}])
  expect(await run('delete', '000-006', '--photo', uuid(600))).toBe(0)
  expect(homebox.find('Parka').attachments.map(({title}) => title)).toEqual([
    'label.webp',
  ])
})

test.each([
  ['POST', 'actions/wipe-inventory'],
  ['post', '/api/v1/actions//wipe-inventory/'],
  ['POST', 'actions/%77ipe-inventory'],
  ['DELETE', `entities/${uuid(6)}`],
  ['PUT', `entities/${uuid(6)}?x=1`],
  ['DELETE', 'groups'],
  ['DELETE', 'users/self'],
  ['POST', 'users/self/api-keys'],
])('api refuses %s %s', async (verb, path) => {
  expect(await run('api', verb, path)).toBe(1)
  expect(err).toContain('is refused')
  expect(homebox.calls).toEqual([])
})

test('a refused key says how to replace it, and is not printed', async () => {
  key = 'hb_expired'
  expect(await run('list')).toBe(1)
  expect(err).toContain('it may have expired')
  expect(err).not.toContain('hb_expired')
})
