import {mkdir, stat, writeFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {z} from 'zod'
import {
  below,
  findNamed,
  findType,
  SEPARATOR,
  typeName,
  type Catalog,
} from './catalog.ts'
import type {HomeboxClient} from './client.ts'

const Ref = z.object({id: z.string(), name: z.string()})
const Field = z.object({
  id: z.string().optional(),
  type: z.string(),
  name: z.string(),
  textValue: z.string(),
  numberValue: z.number(),
  booleanValue: z.boolean(),
})
export type Field = z.output<typeof Field>

const Attachment = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  primary: z.boolean(),
  mimeType: z.string().optional(),
})

const summary = {
  id: z.string(),
  assetId: z.string(),
  name: z.string(),
  description: z.string(),
  quantity: z.number(),
  archived: z.boolean(),
  entityType: z.object({
    id: z.string(),
    name: z.string(),
    isLocation: z.boolean(),
  }),
  parent: Ref.nullish(),
  tags: z.array(Ref),
}
const Summary = z.object(summary)
type Summary = z.output<typeof Summary>

/** Homebox calls it an entity: a thing, or a location, which is also a box. */
const Thing = z.object({
  ...summary,
  insured: z.boolean(),
  serialNumber: z.string(),
  modelNumber: z.string(),
  manufacturer: z.string(),
  lifetimeWarranty: z.boolean(),
  warrantyExpires: z.string(),
  warrantyDetails: z.string(),
  purchaseDate: z.string(),
  purchaseFrom: z.string(),
  purchasePrice: z.number(),
  soldDate: z.string(),
  soldTo: z.string(),
  soldPrice: z.number(),
  soldNotes: z.string(),
  notes: z.string(),
  syncChildEntityLocations: z.boolean(),
  location: Ref.nullish(),
  locationId: z.string().nullish(),
  fields: z.array(Field),
  attachments: z.array(Attachment),
})
export type Thing = z.output<typeof Thing>

export function parseThing(answer: unknown): Thing {
  return Thing.parse(answer)
}

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i
const ASSET = /^\d{3}-\d{3,}$/
const List = z.object({total: z.number(), items: z.array(Summary)})

/** The UUID that an asset id (`000-016`), a UUID or a page's URL stands for. */
export async function resolveId(
  client: HomeboxClient,
  text: string
): Promise<string> {
  const uuid = UUID.exec(text)?.[0]
  if (uuid !== undefined) return uuid.toLowerCase()
  if (!ASSET.test(text)) {
    throw new Error(
      `${JSON.stringify(text)} is no id; give an asset id such as 000-016, as homebox find prints it`
    )
  }
  const {items} = z
    .object({items: z.array(Ref).nullable()})
    .parse(await client.request('GET', `assets/${text}`))
  const [found, ...others] = items ?? []
  if (found === undefined) throw new Error(`nothing has the id ${text}`)
  if (others.length > 0) {
    throw new Error(
      `${others.length + 1} things have the id ${text}; give the UUID of one: ${[found, ...others].map((item) => `${item.id} (${item.name})`).join(', ')}`
    )
  }
  return found.id
}

export async function getThing(
  client: HomeboxClient,
  id: string
): Promise<Thing> {
  return parseThing(await client.request('GET', `entities/${id}`))
}

export function pageUrl(
  client: HomeboxClient,
  id: string,
  isLocation: boolean
): string {
  return `${client.url}/${isLocation ? 'location' : 'item'}/${id}`
}

/**
 * Where something is, as a path, which for what is in another thing ends with
 * that thing. Homebox can also give it a location of its own, apart from the
 * thing it belongs to: `part_of` then names that thing.
 */
function whereIs(
  catalog: Catalog,
  thing: Pick<Thing, 'parent' | 'location' | 'locationId'>
): {in: string | null; part_of?: string} {
  const {parent, location, locationId} = thing
  if (parent == null) return {in: null}
  const above =
    location == null ? undefined : catalog.locations.get(location.id)
  const path = above?.path ?? (location == null ? [] : [location.name])
  if (location?.id === parent.id) return {in: path.join(SEPARATOR)}
  if (locationId != null) {
    return {in: path.join(SEPARATOR), part_of: parent.name}
  }
  return {in: [...path, parent.name].join(SEPARATOR)}
}

export interface FindOptions {
  query?: string
  tags: string[]
  type?: string
  in?: string
  archived: boolean
  withoutPhoto: boolean
  limit: number
  page: number
}

export async function find(
  client: HomeboxClient,
  catalog: Catalog,
  options: FindOptions
): Promise<unknown> {
  const params = new URLSearchParams({
    page: String(options.page),
    pageSize: String(options.limit),
    orderBy: 'name',
  })
  if (options.query !== undefined) params.set('q', options.query)
  // Without a type filter, Homebox leaves the locations out.
  const types =
    options.type === undefined
      ? catalog.types
      : [findType(catalog, options.type)]
  for (const type of types) params.append('entityTypeIds', type.id)
  for (const tag of options.tags) {
    params.append('tags', findNamed('tag', catalog.tags, tag).id)
  }
  if (options.tags.length > 1) params.set('matchAllTags', 'true')
  if (options.in !== undefined) {
    const place = findNamed('location', catalog.locations, options.in)
    for (const id of below(catalog, place)) params.append('parentIds', id)
  }
  if (options.archived) params.set('includeArchived', 'true')
  if (options.withoutPhoto) params.set('onlyWithoutPhoto', 'true')
  const {total, items} = List.parse(
    await client.request('GET', `entities?${params}`)
  )
  return {
    total,
    ...(total > options.page * options.limit
      ? {next_page: options.page + 1}
      : {}),
    things: await Promise.all(
      items.map((item) => brief(client, catalog, item))
    ),
  }
}

async function brief(
  client: HomeboxClient,
  catalog: Catalog,
  item: Summary
): Promise<Record<string, unknown>> {
  // A list tells what an item is in, but not where that thing is.
  const {parent} = item
  const nested = parent != null && !catalog.locations.has(parent.id)
  const where = nested
    ? await getThing(client, item.id)
    : {parent, location: parent}
  return withoutEmpty({
    id: item.assetId || item.id,
    name: item.name,
    type: typeName(item.entityType.name),
    ...whereIs(catalog, where),
    description: item.description,
    quantity: item.quantity === 1 ? undefined : item.quantity,
    tags: item.tags.map((tag) => tag.name),
    archived: item.archived,
    url: pageUrl(client, item.id, item.entityType.isLocation),
  })
}

export async function show(
  client: HomeboxClient,
  catalog: Catalog,
  id: string
): Promise<unknown> {
  const thing = await getThing(client, id)
  const inside = await contents(client, catalog, id)
  return withoutEmpty({
    id: thing.assetId || thing.id,
    uuid: thing.id,
    name: thing.name,
    type: typeName(thing.entityType.name),
    ...whereIs(catalog, thing),
    description: thing.description,
    quantity: thing.quantity,
    tags: thing.tags.map((tag) => tag.name),
    fields: Object.fromEntries(
      thing.fields.map((field) => [field.name, fieldValue(field)])
    ),
    manufacturer: thing.manufacturer,
    model: thing.modelNumber,
    serial: thing.serialNumber,
    purchase_price: thing.purchasePrice,
    purchase_from: thing.purchaseFrom,
    purchase_date: thing.purchaseDate,
    warranty_until: thing.warrantyExpires,
    warranty_details: thing.warrantyDetails,
    lifetime_warranty: thing.lifetimeWarranty,
    insured: thing.insured,
    sold_to: thing.soldTo,
    sold_price: thing.soldPrice,
    sold_date: thing.soldDate,
    sold_notes: thing.soldNotes,
    notes: thing.notes,
    archived: thing.archived,
    attachments: thing.attachments.map((file) =>
      withoutEmpty({
        id: file.id,
        name: file.title,
        type: file.type,
        main: file.primary,
      })
    ),
    contents: inside.map((item) =>
      withoutEmpty({
        id: item.assetId || item.id,
        name: item.name,
        type: typeName(item.entityType.name),
        archived: item.archived,
      })
    ),
    url: pageUrl(client, thing.id, thing.entityType.isLocation),
  })
}

/**
 * What is directly in a location or a thing, archived things included, and
 * what belongs to a thing but has a location of its own.
 */
export async function contents(
  client: HomeboxClient,
  catalog: Catalog,
  id: string
): Promise<Summary[]> {
  const all = new URLSearchParams({includeArchived: 'true', orderBy: 'name'})
  for (const type of catalog.types) all.append('entityTypeIds', type.id)
  const here = new URLSearchParams(all)
  // This filter goes by location, so it leaves out what has its own.
  here.set('parentIds', id)
  const [everything, located] = await Promise.all(
    [all, here].map(
      async (params) =>
        List.parse(await client.request('GET', `entities?${params}`)).items
    )
  )
  const ids = new Set(located?.map((item) => item.id))
  return (everything ?? []).filter(
    (item) => ids.has(item.id) || item.parent?.id === id
  )
}

export function fieldValue(field: Field): string | number | boolean {
  if (field.type === 'number') return field.numberValue
  if (field.type === 'boolean') return field.booleanValue
  return field.textValue
}

/** Leaves out what is not filled in, so an answer shows only what is known. */
function withoutEmpty(
  record: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).filter(
      ([key, value]) =>
        value !== undefined &&
        value !== null &&
        value !== '' &&
        (value !== 0 || key === 'quantity') &&
        value !== false &&
        !(Array.isArray(value) && value.length === 0) &&
        !(typeof value === 'object' && Object.keys(value).length === 0)
    )
  )
}

/** Saves the photos and files of a thing in a folder, and returns their paths. */
export async function saveFiles(
  client: HomeboxClient,
  thing: Thing,
  dir: string,
  only?: string
): Promise<string[]> {
  await mkdir(dir, {recursive: true})
  const saved: string[] = []
  for (const [i, file] of thing.attachments.entries()) {
    if (only !== undefined && file.id !== only) continue
    // A link to another site: its address is in the record, no file is here.
    if (file.mimeType === 'link/url') continue
    const response = await client.raw(
      'GET',
      `entities/${thing.id}/attachments/${file.id}`
    )
    const name = file.title.replace(/[^\p{L}\p{N}._-]+/gu, '_')
    const path = nodePath.join(
      dir,
      `${thing.assetId || thing.id}-${i + 1}-${name}`
    )
    await writeFile(path, Buffer.from(await response.arrayBuffer()))
    saved.push(path)
  }
  return saved
}

/**
 * Deletes a thing, or one of its photos. Homebox has no trash, so the record
 * and the files are saved first. What is inside would stay without a place, so
 * a location or thing that holds something is refused.
 */
export async function remove(
  client: HomeboxClient,
  catalog: Catalog,
  id: string,
  options: {photo?: string; stateDir: string; now: Date}
): Promise<unknown> {
  // Saved as Homebox gives it, with what this CLI does not know.
  const record = await client.request('GET', `entities/${id}`)
  const thing = parseThing(record)
  const {photo} = options
  const gone = thing.attachments.find((file) => file.id === photo)
  if (photo === undefined) {
    const inside = await contents(client, catalog, id)
    if (inside.length > 0) {
      throw new Error(
        `${thing.name} is not empty, and what is in it would lose its place; move it first: ${inside
          .slice(0, 5)
          .map((item) => `${item.assetId} ${item.name}`)
          .join(', ')}`
      )
    }
  } else if (gone === undefined) {
    throw new Error(
      `${thing.name} has no photo ${photo}; homebox show lists them`
    )
  }
  const stamp = options.now.toISOString().replace(/[:.]/g, '-')
  const dir = nodePath.join(
    options.stateDir,
    'deleted',
    `${stamp}-${thing.assetId || thing.id}`
  )
  const files = await saveFiles(client, thing, dir, photo)
  for (const file of files) {
    if ((await stat(file)).size === 0) {
      throw new Error(`${file} was saved empty, so nothing was deleted`)
    }
  }
  const maintenance = await client.request('GET', `entities/${id}/maintenance`)
  await writeFile(
    nodePath.join(dir, 'thing.json'),
    JSON.stringify({thing: record, maintenance}, null, 2)
  )
  if (gone === undefined) {
    await client.request('DELETE', `entities/${id}`)
    return {deleted: thing.name, saved_in: dir}
  }
  const path = `entities/${id}/attachments`
  await client.request('DELETE', `${path}/${gone.id}`)
  // Homebox picks no new main photo, and a thing without one looks photoless.
  const next = thing.attachments.find(
    (file) => file.type === 'photo' && file.id !== gone.id
  )
  if (gone.primary && next !== undefined) {
    await client.request('PUT', `${path}/${next.id}`, {
      type: 'photo',
      title: next.title,
      primary: true,
    })
  }
  return {deleted: `photo ${gone.title} of ${thing.name}`, saved_in: dir}
}
