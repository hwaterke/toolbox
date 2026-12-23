import {randomUUID} from 'node:crypto'
import {
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises'
import nodePath from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {z} from 'zod'
import {findNamed, findType, SEPARATOR, type Catalog} from './catalog.ts'
import type {HomeboxClient} from './client.ts'
import {
  fieldValue,
  getThing,
  pageUrl,
  parseThing,
  resolveId,
  type Field,
  type Thing,
} from './things.ts'

const text = (max: number) => z.string().trim().max(max)
const date = z.union([z.iso.date(), z.null()])
const price = z.number().nonnegative()

const Entry = z
  .strictObject({
    id: z.string().optional(),
    type: z.string().optional(),
    name: text(255).min(1).optional(),
    in: z.string().nullable().optional(),
    description: text(1000).optional(),
    quantity: z.number().nonnegative().optional(),
    tags: z.array(z.string()).optional(),
    add_tags: z.array(z.string()).optional(),
    remove_tags: z.array(z.string()).optional(),
    fields: z
      .record(text(255).min(1), z.string().trim().min(1).nullable())
      .optional(),
    manufacturer: text(255).optional(),
    model: text(255).optional(),
    serial: text(255).optional(),
    purchase_price: price.optional(),
    purchase_from: text(255).optional(),
    purchase_date: date.optional(),
    warranty_until: date.optional(),
    warranty_details: text(1000).optional(),
    insured: z.boolean().optional(),
    sold_to: text(255).optional(),
    sold_price: price.optional(),
    sold_date: date.optional(),
    sold_notes: text(1000).optional(),
    notes: text(1000).optional(),
    archived: z.boolean().optional(),
    photos: z.array(z.string()).optional(),
  })
  .refine((entry) => entry.id !== undefined || entry.name !== undefined, {
    message: 'give an id to change a thing, or a name to add one',
  })
  .refine(
    (entry) =>
      entry.tags === undefined ||
      (entry.add_tags === undefined && entry.remove_tags === undefined),
    {message: 'tags sets the whole list; leave out add_tags and remove_tags'}
  )
type Entry = z.output<typeof Entry>

export const Plan = z.strictObject({
  description: z.string().trim().min(1),
  things: z.array(Entry).min(1),
})
export type Plan = z.output<typeof Plan>

/**
 * The body of an update. Homebox replaces the whole thing with it: what a
 * body leaves out is erased, so it is always built from the thing as it is.
 */
interface Payload {
  name: string
  description: string
  quantity: number
  entityTypeId: string
  parentId: string | null
  locationId: string | null
  tagIds: string[]
  fields: Field[]
  manufacturer: string
  modelNumber: string
  serialNumber: string
  purchasePrice: number
  purchaseFrom: string
  purchaseDate: string
  lifetimeWarranty: boolean
  warrantyExpires: string
  warrantyDetails: string
  insured: boolean
  soldTo: string
  soldPrice: number
  soldDate: string
  soldNotes: string
  notes: string
  archived: boolean
  assetId: string
  syncChildEntityLocations: boolean
}

function toPayload(thing: Thing): Payload {
  return {
    name: thing.name,
    description: thing.description,
    quantity: thing.quantity,
    entityTypeId: thing.entityType.id,
    parentId: thing.parent?.id ?? null,
    locationId: thing.locationId ?? null,
    tagIds: thing.tags.map((tag) => tag.id).sort(),
    fields: thing.fields,
    manufacturer: thing.manufacturer,
    modelNumber: thing.modelNumber,
    serialNumber: thing.serialNumber,
    purchasePrice: thing.purchasePrice,
    purchaseFrom: thing.purchaseFrom,
    purchaseDate: thing.purchaseDate,
    lifetimeWarranty: thing.lifetimeWarranty,
    warrantyExpires: thing.warrantyExpires,
    warrantyDetails: thing.warrantyDetails,
    insured: thing.insured,
    soldTo: thing.soldTo,
    soldPrice: thing.soldPrice,
    soldDate: thing.soldDate,
    soldNotes: thing.soldNotes,
    notes: thing.notes,
    archived: thing.archived,
    assetId: thing.assetId,
    syncChildEntityLocations: thing.syncChildEntityLocations,
  }
}

/** The plan's name of each value of a payload. */
const LABELS = {
  name: 'name',
  description: 'description',
  quantity: 'quantity',
  entityTypeId: 'type',
  parentId: 'in',
  locationId: 'location',
  tagIds: 'tags',
  manufacturer: 'manufacturer',
  modelNumber: 'model',
  serialNumber: 'serial',
  purchasePrice: 'purchase_price',
  purchaseFrom: 'purchase_from',
  purchaseDate: 'purchase_date',
  lifetimeWarranty: 'lifetime_warranty',
  warrantyExpires: 'warranty_until',
  warrantyDetails: 'warranty_details',
  insured: 'insured',
  soldTo: 'sold_to',
  soldPrice: 'sold_price',
  soldDate: 'sold_date',
  soldNotes: 'sold_notes',
  notes: 'notes',
  archived: 'archived',
} as const satisfies Partial<Record<keyof Payload, string>>
type Key = keyof typeof LABELS
const KEYS = Object.keys(LABELS) as Key[]

/** What differs between two payloads, `[from, to]`, with names in place of ids. */
function diff(
  catalog: Catalog,
  from: Payload,
  to: Payload
): Record<string, [unknown, unknown]> {
  const changes: Record<string, [unknown, unknown]> = {}
  for (const key of KEYS) {
    if (isDeepStrictEqual(from[key], to[key])) continue
    changes[LABELS[key]] = [
      readable(catalog, key, from),
      readable(catalog, key, to),
    ]
  }
  for (const name of fieldNames(from, to)) {
    const [was, is] = [field(from, name), field(to, name)]
    if (sameField(was, is)) continue
    changes[`field ${name}`] = [
      was === undefined ? null : fieldValue(was),
      is === undefined ? null : fieldValue(is),
    ]
  }
  return changes
}

function same(catalog: Catalog, a: Payload, b: Payload): boolean {
  return Object.keys(diff(catalog, a, b)).length === 0
}

function readable(catalog: Catalog, key: Key, payload: Payload): unknown {
  switch (key) {
    case 'entityTypeId':
      return (
        catalog.types.find((type) => type.id === payload.entityTypeId)?.name ??
        payload.entityTypeId
      )
    case 'parentId':
    case 'locationId': {
      const id = payload[key]
      return id === null
        ? null
        : (catalog.locations.get(id)?.path.join(SEPARATOR) ?? id)
    }
    case 'tagIds':
      return payload.tagIds.map((id) => catalog.tags.get(id)?.path.at(-1) ?? id)
    default:
      return payload[key]
  }
}

function field(payload: Payload, name: string): Field | undefined {
  return payload.fields.find((item) => item.name === name)
}

function fieldNames(...payloads: Payload[]): string[] {
  return [
    ...new Set(payloads.flatMap(({fields}) => fields.map(({name}) => name))),
  ]
}

function sameField(a: Field | undefined, b: Field | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.type === b.type && fieldValue(a) === fieldValue(b)
}

/** The fields with one set, replaced under its own id, or taken off. */
function withField(
  fields: Field[],
  name: string,
  value: Field | undefined
): Field[] {
  const index = fields.findIndex((item) => item.name === name)
  if (index === -1) {
    if (value === undefined) return fields
    const {id: _id, ...added} = value
    return [...fields, added]
  }
  if (value === undefined) return fields.toSpliced(index, 1)
  const {id: _id, ...changed} = value
  const id = fields[index]?.id
  return fields.with(index, {...changed, ...(id === undefined ? {} : {id})})
}

function textField(name: string, textValue: string): Field {
  return {type: 'text', name, textValue, numberValue: 0, booleanValue: false}
}

interface Step {
  action: 'add' | 'edit'
  /** The thing's id, or for one to add, a stand-in until it has one. */
  id: string
  isLocation: boolean
  /** Undefined for a thing to add. */
  before?: Payload
  after: Payload
  photos: string[]
}

/** Reads what the plan names and works out each change. Writes nothing. */
async function prepare(
  client: HomeboxClient,
  catalog: Catalog,
  plan: Plan
): Promise<Step[]> {
  const steps: Step[] = []
  const errors: string[] = []
  for (const [i, entry] of plan.things.entries()) {
    try {
      const step = await prepareOne(client, catalog, entry)
      if (step.action === 'edit' && steps.some(({id}) => id === step.id)) {
        throw new Error(
          'the plan changes this thing twice; put it in one entry'
        )
      }
      steps.push(step)
      // A box the plan adds can hold the things that come after it.
      if (step.action === 'add' && step.isLocation) {
        const above =
          step.after.parentId === null
            ? []
            : (catalog.locations.get(step.after.parentId)?.path ?? [])
        catalog.locations.set(step.id, {
          id: step.id,
          path: [...above, step.after.name],
        })
      }
    } catch (error) {
      errors.push(
        `thing ${i + 1} (${entry.id ?? entry.name}): ${(error as Error).message}`
      )
    }
  }
  if (errors.length > 0) {
    throw new Error(`nothing was written:\n${errors.join('\n')}`)
  }
  return steps
}

async function prepareOne(
  client: HomeboxClient,
  catalog: Catalog,
  entry: Entry
): Promise<Step> {
  const id =
    entry.id === undefined ? undefined : await resolveId(client, entry.id)
  const before =
    id === undefined ? undefined : toPayload(await getThing(client, id))
  const type =
    entry.type === undefined && before !== undefined
      ? catalog.types.find((item) => item.id === before.entityTypeId)
      : findType(catalog, entry.type ?? 'Item')
  const was = catalog.types.find((item) => item.id === before?.entityTypeId)
  if (type === undefined) throw new Error('its type is unknown')
  if (was !== undefined && was.isLocation !== type.isLocation) {
    throw new Error(`its type cannot go from ${was.name} to ${type.name}`)
  }

  const after: Payload = {
    ...(before ?? EMPTY),
    entityTypeId: type.id,
    ...defined({
      name: entry.name,
      description: entry.description,
      quantity: entry.quantity,
      manufacturer: entry.manufacturer,
      modelNumber: entry.model,
      serialNumber: entry.serial,
      purchasePrice: entry.purchase_price,
      purchaseFrom: entry.purchase_from,
      purchaseDate: day(entry.purchase_date),
      warrantyExpires: day(entry.warranty_until),
      warrantyDetails: entry.warranty_details,
      insured: entry.insured,
      soldTo: entry.sold_to,
      soldPrice: entry.sold_price,
      soldDate: day(entry.sold_date),
      soldNotes: entry.sold_notes,
      notes: entry.notes,
      archived: entry.archived,
    }),
  }

  if (entry.in !== undefined) {
    after.parentId = await place(client, catalog, entry.in, id)
    // An own location, apart from the parent's, would keep it where it was.
    if (after.parentId !== before?.parentId) after.locationId = null
  }
  if (after.parentId === null && !type.isLocation) {
    if (entry.in !== undefined || before === undefined) {
      throw new Error('say where it is, with "in"')
    }
  }
  if (type.isLocation) refuseSameLocation(catalog, id, after)

  const tagId = (name: string) => findNamed('tag', catalog.tags, name).id
  const removed = new Set(entry.remove_tags?.map(tagId))
  after.tagIds = [
    ...new Set([
      ...(entry.tags?.map(tagId) ?? after.tagIds),
      ...(entry.add_tags?.map(tagId) ?? []),
    ]),
  ]
    .filter((tag) => !removed.has(tag))
    .sort()

  for (const [name, value] of Object.entries(entry.fields ?? {})) {
    const same = after.fields.filter((item) => item.name === name)
    if (same.length > 1 || (same[0] !== undefined && same[0].type !== 'text')) {
      throw new Error(
        `change the field ${name} in Homebox: it is no single text`
      )
    }
    after.fields = withField(
      after.fields,
      name,
      value === null ? undefined : textField(name, value)
    )
  }

  const photos = (entry.photos ?? []).map((file) => nodePath.resolve(file))
  for (const file of photos) {
    if (!(await stat(file).catch(() => undefined))?.isFile()) {
      throw new Error(`there is no photo ${file}`)
    }
  }
  return {
    action: id === undefined ? 'add' : 'edit',
    id: id ?? `new-${randomUUID()}`,
    isLocation: type.isLocation,
    ...(before === undefined ? {} : {before}),
    after,
    photos,
  }
}

const EMPTY: Payload = {
  name: '',
  description: '',
  quantity: 1,
  entityTypeId: '',
  parentId: null,
  locationId: null,
  tagIds: [],
  fields: [],
  manufacturer: '',
  modelNumber: '',
  serialNumber: '',
  purchasePrice: 0,
  purchaseFrom: '',
  purchaseDate: '',
  lifetimeWarranty: false,
  warrantyExpires: '',
  warrantyDetails: '',
  insured: false,
  soldTo: '',
  soldPrice: 0,
  soldDate: '',
  soldNotes: '',
  notes: '',
  archived: false,
  assetId: '',
  syncChildEntityLocations: false,
}

/** A cleared date is an empty string to Homebox. */
function day(value: string | null | undefined): string | undefined {
  return value === null ? '' : value
}

function defined<T extends object>(
  values: T
): {[K in keyof T]?: Exclude<T[K], undefined>} {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined)
  ) as {[K in keyof T]?: Exclude<T[K], undefined>}
}

/** The id of where something goes: a location by name, or anything by its id. */
async function place(
  client: HomeboxClient,
  catalog: Catalog,
  where: string | null,
  self: string | undefined
): Promise<string | null> {
  if (where === null) return null
  const id = /^\d{3}-\d{3,}$/.test(where.trim())
    ? await resolveId(client, where.trim())
    : findNamed('location', catalog.locations, where).id
  const own = self === undefined ? undefined : catalog.locations.get(self)
  const target = catalog.locations.get(id)
  if (
    id === self ||
    (own !== undefined &&
      target !== undefined &&
      own.path.every((part, i) => part === target.path[i]))
  ) {
    throw new Error('it cannot go inside itself')
  }
  return id
}

function refuseSameLocation(
  catalog: Catalog,
  id: string | undefined,
  after: Payload
): void {
  const above =
    after.parentId === null
      ? []
      : (catalog.locations.get(after.parentId)?.path ?? [])
  const path = [...above, after.name].join(SEPARATOR).toLowerCase()
  for (const item of catalog.locations.values()) {
    if (item.id !== id && item.path.join(SEPARATOR).toLowerCase() === path) {
      throw new Error(
        `there is already a location ${item.path.join(SEPARATOR)}`
      )
    }
  }
}

const Entity = z.object({
  id: z.string(),
  name: z.string(),
  action: z.enum(['add', 'edit']),
  before: z.custom<Payload>().optional(),
  after: z.custom<Payload>(),
  status: z.enum(['pending', 'done', 'failed']),
  photos: z.number(),
  error: z.string().optional(),
})
const Batch = z.object({
  id: z.string(),
  description: z.string(),
  undoes: z.string().optional(),
  entries: z.array(Entity),
})
type Batch = z.output<typeof Batch>

export interface Store {
  dir: string
  now: () => Date
}

export interface WriteOptions {
  dryRun: boolean
  convert: (file: string) => Promise<Buffer>
}

export async function apply(
  client: HomeboxClient,
  catalog: Catalog,
  store: Store,
  plan: Plan,
  options: WriteOptions
): Promise<unknown> {
  const steps = await prepare(client, catalog, plan)
  return write(client, catalog, store, plan.description, steps, options)
}

async function write(
  client: HomeboxClient,
  catalog: Catalog,
  store: Store,
  description: string,
  steps: Step[],
  options: WriteOptions,
  undoes?: string
): Promise<{ok: boolean} & Record<string, unknown>> {
  // Of a thing to add, only the new values; of one to change, from and to.
  const planned = steps.map((step) => {
    const changes = diff(catalog, step.before ?? EMPTY, step.after)
    return {
      step,
      changes:
        step.before === undefined
          ? Object.fromEntries(
              Object.entries(changes).map(([what, [, to]]) => [what, to])
            )
          : changes,
    }
  })
  if (options.dryRun) {
    return {
      ok: true,
      dry_run: true,
      things: planned.map(({step, changes}) => ({
        ...(step.action === 'edit' ? {id: step.after.assetId || step.id} : {}),
        name: step.before?.name ?? step.after.name,
        ...(step.action === 'edit' ? {changes} : {new: changes}),
        ...(step.photos.length > 0 ? {photos: step.photos} : {}),
      })),
    }
  }
  const batch: Batch = {
    id: await newBatchId(store),
    description,
    ...(undoes === undefined ? {} : {undoes}),
    entries: [],
  }
  const ids = new Map<string, string>()
  const things: Record<string, unknown>[] = []
  for (const {step, changes} of planned) {
    const entry: Batch['entries'][number] = {
      id: step.id,
      name: step.after.name,
      action: step.action,
      ...(step.before === undefined ? {} : {before: step.before}),
      after: step.after,
      status: 'pending',
      photos: 0,
    }
    batch.entries.push(entry)
    await save(store, batch)
    try {
      // Converted before the write, so a bad photo leaves the thing untouched.
      const photos = []
      for (const file of step.photos) {
        photos.push({
          name: `${nodePath.parse(file).name}.webp`,
          data: await options.convert(file),
        })
      }
      const parent = step.after.parentId
      if (parent?.startsWith('new-') === true) {
        const real = ids.get(parent)
        if (real === undefined) throw new Error('its location was not added')
        step.after.parentId = real
      }
      let thing: Thing
      if (step.before === undefined) {
        thing = await add(client, step.after)
        ids.set(step.id, thing.id)
        const named = catalog.locations.get(step.id)
        if (named !== undefined) catalog.locations.set(thing.id, named)
        step.after.assetId = thing.assetId
        entry.id = thing.id
        await save(store, batch)
      } else {
        thing = await getThing(client, step.id)
      }
      if (!same(catalog, toPayload(thing), step.after)) {
        thing = parseThing(
          await client.request('PUT', `entities/${thing.id}`, {
            id: thing.id,
            ...step.after,
          })
        )
      }
      const wrong = Object.keys(diff(catalog, step.after, toPayload(thing)))
      if (wrong.length > 0) {
        throw new Error(`homebox kept another value for ${wrong.join(', ')}`)
      }
      for (const photo of photos) {
        const main = !thing.attachments.some(
          (file) => file.type === 'photo' && file.primary
        )
        thing = await upload(client, thing, photo, main)
        entry.photos += 1
      }
      entry.status = 'done'
    } catch (error) {
      entry.status = 'failed'
      entry.error = (error as Error).message
    }
    await save(store, batch)
    const known = !entry.id.startsWith('new-')
    things.push({
      ...(known ? {id: step.after.assetId || entry.id} : {}),
      name: step.after.name,
      action: step.action,
      status: entry.status,
      ...(entry.error === undefined ? {} : {error: entry.error}),
      ...(step.action === 'edit' ? {changes} : {}),
      ...(step.photos.length > 0 ? {photos_added: entry.photos} : {}),
      ...(known ? {url: pageUrl(client, entry.id, step.isLocation)} : {}),
    })
  }
  return {
    ok: batch.entries.every((entry) => entry.status === 'done'),
    batch: batch.id,
    things,
  }
}

async function add(client: HomeboxClient, after: Payload): Promise<Thing> {
  return parseThing(
    await client.request('POST', 'entities', {
      name: after.name,
      description: after.description,
      quantity: after.quantity,
      parentId: after.parentId,
      entityTypeId: after.entityTypeId,
      manufacturer: after.manufacturer,
      modelNumber: after.modelNumber,
      tagIds: after.tagIds,
    })
  )
}

async function upload(
  client: HomeboxClient,
  thing: Thing,
  photo: {name: string; data: Buffer},
  main: boolean
): Promise<Thing> {
  const form = new FormData()
  form.set('name', photo.name)
  form.set('type', 'photo')
  form.set('primary', String(main))
  form.set(
    'file',
    new Blob([new Uint8Array(photo.data)], {type: 'image/webp'}),
    photo.name
  )
  const path = `entities/${thing.id}`
  await client.request('POST', `${path}/attachments`, form)
  const after = await getThing(client, thing.id)
  if (after.attachments.length !== thing.attachments.length + 1) {
    throw new Error(`homebox did not keep the photo ${photo.name}`)
  }
  return after
}

/**
 * Puts back what a batch changed, value by value. A value changed again since
 * is drift, and leaves the thing alone unless `force`. What the batch added
 * stays: only `homebox delete` deletes.
 */
export async function undo(
  client: HomeboxClient,
  catalog: Catalog,
  store: Store,
  id: string,
  options: {force: boolean}
): Promise<unknown> {
  const batch = await load(store, id)
  const steps: Step[] = []
  const left: Record<string, unknown>[] = []
  for (const entry of batch.entries) {
    const {before, after} = entry
    if (entry.action === 'add' || before === undefined) {
      if (!entry.id.startsWith('new-')) {
        left.push({
          id: after.assetId || entry.id,
          name: entry.name,
          status: 'added; undo does not delete it, homebox delete does',
        })
      }
      continue
    }
    const thing = await getThing(client, entry.id)
    const now = toPayload(thing)
    const target: Payload = {...now}
    const drifted: string[] = []
    for (const key of KEYS) {
      if (isDeepStrictEqual(before[key], after[key])) continue
      if (isDeepStrictEqual(now[key], before[key])) continue
      if (!isDeepStrictEqual(now[key], after[key])) drifted.push(LABELS[key])
      Object.assign(target, {[key]: before[key]})
    }
    for (const name of fieldNames(before, after)) {
      const [was, is, current] = [before, after, now].map((payload) =>
        field(payload, name)
      )
      if (sameField(was, is) || sameField(current, was)) continue
      if (!sameField(current, is)) drifted.push(`field ${name}`)
      target.fields = withField(target.fields, name, was)
    }
    if (drifted.length > 0 && !options.force) {
      left.push({
        id: now.assetId || entry.id,
        name: now.name,
        status: `changed since: ${drifted.join(', ')}`,
      })
      continue
    }
    if (same(catalog, now, target)) continue
    steps.push({
      action: 'edit',
      id: entry.id,
      isLocation: thing.entityType.isLocation,
      before: now,
      after: target,
      photos: [],
    })
  }
  if (steps.length === 0) return {ok: left.length === 0, things: [], left}
  const report = await write(
    client,
    catalog,
    store,
    `Undo ${batch.id}: ${batch.description}`,
    steps,
    {dryRun: false, convert: () => Promise.reject(new Error('no photos'))},
    batch.id
  )
  return {...report, ok: report.ok && left.length === 0, left}
}

export async function batches(store: Store, limit: number): Promise<unknown> {
  const files = await readdir(folder(store)).catch(() => [])
  const ids = files
    .filter((file) => file.endsWith('.json'))
    .map((file) => nodePath.parse(file).name)
    .sort()
    .reverse()
    .slice(0, limit)
  return Promise.all(
    ids.map(async (id) => {
      const batch = await load(store, id)
      const count = (status: string) =>
        batch.entries.filter((entry) => entry.status === status).length
      return {
        id,
        description: batch.description,
        ...(batch.undoes === undefined ? {} : {undoes: batch.undoes}),
        done: count('done'),
        failed: count('failed') + count('pending'),
        things: batch.entries.map((entry) => entry.name),
      }
    })
  )
}

function folder(store: Store): string {
  return nodePath.join(store.dir, 'batches')
}

async function newBatchId(store: Store): Promise<string> {
  const base = store.now().toISOString().slice(0, 19).replace(/:/g, '-')
  const taken = new Set(await readdir(folder(store)).catch(() => []))
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`
    if (!taken.has(`${id}.json`)) return id
  }
}

async function load(store: Store, id: string): Promise<Batch> {
  const file = nodePath.join(folder(store), `${nodePath.basename(id)}.json`)
  const content = await readFile(file, 'utf8').catch(() => {
    throw new Error(`there is no batch ${id}; homebox batches lists them`)
  })
  return Batch.parse(JSON.parse(content))
}

/** Written whole, then renamed, so a run cut short leaves a readable file. */
async function save(store: Store, batch: Batch): Promise<void> {
  await mkdir(folder(store), {recursive: true})
  const file = nodePath.join(folder(store), `${batch.id}.json`)
  await writeFile(`${file}.tmp`, JSON.stringify(batch, null, 2))
  await rename(`${file}.tmp`, file)
}
