import {randomBytes} from 'node:crypto'
import {mkdir, readdir, readFile, writeFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import type {PaperlessClient} from '@hwaterke/paperless-client'
import {z} from 'zod'
import type {Config} from './config.ts'
import {
  DocumentRecord,
  nameOf,
  resolve,
  type CustomFieldValue,
  type Taxonomy,
} from './taxonomy.ts'

const nameOrId = z.union([z.string().min(1), z.number().int()])

/**
 * One document's changes in a plan. Names are the ones of the Paperless UI.
 * Keys left out are left alone; `null` clears a correspondent, type or path.
 * `tags` sets the whole list; `add_tags` and `remove_tags` change it.
 * `custom_fields` sets values by field name, adding the field when the
 * document lacks it; `remove_custom_fields` takes fields off.
 */
const Change = z.strictObject({
  id: z.number().int(),
  title: z.string().min(1).optional(),
  created: z.iso.date().optional(),
  correspondent: nameOrId.nullable().optional(),
  document_type: nameOrId.nullable().optional(),
  storage_path: nameOrId.nullable().optional(),
  tags: z.array(nameOrId).optional(),
  add_tags: z.array(nameOrId).optional(),
  remove_tags: z.array(nameOrId).optional(),
  custom_fields: z.record(z.string(), z.unknown()).optional(),
  remove_custom_fields: z.array(z.string()).optional(),
})
export const Plan = z.strictObject({
  description: z.string().min(1),
  changes: z.array(Change).min(1),
})
export type Plan = z.output<typeof Plan>

/** The fields a PATCH sends, as the API names them. */
type Body = Partial<{
  title: string
  created: string
  correspondent: number | null
  document_type: number | null
  storage_path: number | null
  tags: number[]
  custom_fields: CustomFieldValue[]
}>

const Entry = z.object({
  id: z.number().int(),
  title: z.string(),
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  status: z.enum(['pending', 'applied', 'failed', 'undone', 'drifted']),
  error: z.string().optional(),
})
const Batch = z.object({
  id: z.string(),
  description: z.string(),
  started: z.string(),
  undo_of: z.string().optional(),
  undone_by: z.string().optional(),
  entries: z.array(Entry),
})
type Batch = z.output<typeof Batch>
type Entry = z.output<typeof Entry>

export interface Store {
  dir: string
  now: () => Date
}

function batchFile(store: Store, id: string): string {
  return nodePath.join(store.dir, 'batches', `${id}.json`)
}

async function save(store: Store, batch: Batch): Promise<void> {
  await mkdir(nodePath.join(store.dir, 'batches'), {recursive: true})
  await writeFile(
    batchFile(store, batch.id),
    `${JSON.stringify(batch, null, 2)}\n`
  )
}

async function load(store: Store, id: string): Promise<Batch> {
  const text = await readFile(batchFile(store, id), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        throw new Error(`no batch ${id}; paperless batches lists them`)
      }
      throw error
    }
  )
  return Batch.parse(JSON.parse(text))
}

function newId(store: Store): string {
  const stamp = store.now().toISOString().replace(/[-:]/g, '').slice(0, 15)
  return `${stamp}-${randomBytes(2).toString('hex')}`
}

async function fetchDocument(
  client: PaperlessClient,
  id: number
): Promise<DocumentRecord> {
  return DocumentRecord.parse(
    await client.request(
      'GET',
      `/api/documents/${id}/?fields=id,title,created,correspondent,document_type,storage_path,tags,custom_fields`
    )
  )
}

function current(document: DocumentRecord, key: keyof Body): unknown {
  return key === 'created' ? document.created.slice(0, 10) : document[key]
}

/** The PATCH body of one change, with only the fields that change. */
function bodyOf(
  change: z.output<typeof Change>,
  document: DocumentRecord,
  taxonomy: Taxonomy,
  problems: string[]
): Body {
  const body: Body = {}
  const one = (
    kind: 'correspondents' | 'documentTypes' | 'storagePaths',
    value: string | number | null
  ) =>
    value === null ? null : (resolve(taxonomy, kind, value, problems) ?? null)
  if (change.title !== undefined) body.title = change.title
  if (change.created !== undefined) body.created = change.created
  if (change.correspondent !== undefined) {
    body.correspondent = one('correspondents', change.correspondent)
  }
  if (change.document_type !== undefined) {
    body.document_type = one('documentTypes', change.document_type)
  }
  if (change.storage_path !== undefined) {
    body.storage_path = one('storagePaths', change.storage_path)
  }
  const tagIds = (names: (string | number)[]) =>
    names.flatMap((name) => resolve(taxonomy, 'tags', name, problems) ?? [])
  if (
    change.tags !== undefined ||
    change.add_tags !== undefined ||
    change.remove_tags !== undefined
  ) {
    const tags = new Set(
      change.tags === undefined ? document.tags : tagIds(change.tags)
    )
    for (const tag of tagIds(change.add_tags ?? [])) tags.add(tag)
    for (const tag of tagIds(change.remove_tags ?? [])) tags.delete(tag)
    body.tags = [...tags].sort((a, b) => a - b)
  }
  if (
    change.custom_fields !== undefined ||
    change.remove_custom_fields !== undefined
  ) {
    // A PATCH replaces the whole list: send the fields the document keeps.
    const values = new Map(
      document.custom_fields.map(({field, value}) => [field, value])
    )
    for (const [name, value] of Object.entries(change.custom_fields ?? {})) {
      const field = resolve(taxonomy, 'customFields', name, problems)
      if (field !== undefined) values.set(field, value)
    }
    for (const name of change.remove_custom_fields ?? []) {
      const field = resolve(taxonomy, 'customFields', name, problems)
      if (field !== undefined) values.delete(field)
    }
    body.custom_fields = [...values].map(([field, value]) => ({field, value}))
  }
  // Keep only what differs from the document now.
  for (const key of Object.keys(body) as (keyof Body)[]) {
    const now = current(document, key)
    const next = body[key]
    const same =
      key === 'tags'
        ? isDeepStrictEqual(
            [...document.tags].sort((a, b) => a - b),
            next
          )
        : isDeepStrictEqual(now, next)
    if (same) delete body[key]
  }
  return body
}

/** The custom fields a protect rule keeps a change away from. */
function protectedProblems(
  config: Config,
  taxonomy: Taxonomy,
  document: DocumentRecord,
  body: Body
): string[] {
  if (body.custom_fields === undefined) return []
  const problems: string[] = []
  const before = new Map(document.custom_fields.map((f) => [f.field, f.value]))
  const after = new Map(body.custom_fields.map((f) => [f.field, f.value]))
  for (const rule of config.protect) {
    const when = taxonomy.customFields.find((field) => field.name === rule.when)
    if (when === undefined || before.get(when.id) == null) continue
    for (const name of rule.fields) {
      const field = taxonomy.customFields.find((f) => f.name === name)
      if (field === undefined) continue
      if (
        before.has(field.id) !== after.has(field.id) ||
        !isDeepStrictEqual(before.get(field.id), after.get(field.id))
      ) {
        problems.push(
          `document ${document.id}: ${JSON.stringify(name)} is owned by another tool on documents with ${JSON.stringify(rule.when)}; leave it out of the plan`
        )
      }
    }
  }
  return problems
}

/** A field change in names, as a dry run and a batch report print it. */
function readable(taxonomy: Taxonomy, key: string, value: unknown): unknown {
  switch (key) {
    case 'correspondent':
      return nameOf(taxonomy, 'correspondents', value as number | null)
    case 'document_type':
      return nameOf(taxonomy, 'documentTypes', value as number | null)
    case 'storage_path':
      return nameOf(taxonomy, 'storagePaths', value as number | null)
    case 'tags':
      return (value as number[]).map((tag) => nameOf(taxonomy, 'tags', tag))
    case 'custom_fields':
      return Object.fromEntries(
        (value as CustomFieldValue[]).map(({field, value: v}) => [
          nameOf(taxonomy, 'customFields', field),
          v,
        ])
      )
    default:
      return value
  }
}

function diff(
  taxonomy: Taxonomy,
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Record<string, {from: unknown; to: unknown}> {
  return Object.fromEntries(
    Object.keys(after).map((key) => [
      key,
      {
        from: readable(taxonomy, key, before[key]),
        to: readable(taxonomy, key, after[key]),
      },
    ])
  )
}

/**
 * Checks a whole plan, then applies it document by document. Nothing is
 * written when any name is unknown, or a protected field would change. The
 * old values are saved first, so `undo` can put them back.
 */
export async function apply(
  client: PaperlessClient,
  taxonomy: Taxonomy,
  config: Config,
  store: Store,
  plan: Plan,
  options: {dryRun: boolean}
): Promise<Record<string, unknown>> {
  const problems: string[] = []
  const seen = new Set<number>()
  const work: {document: DocumentRecord; body: Body}[] = []
  for (const change of plan.changes) {
    if (seen.has(change.id)) {
      problems.push(
        `document ${change.id} is in the plan twice; merge its changes`
      )
      continue
    }
    seen.add(change.id)
    const document = await fetchDocument(client, change.id)
    const body = bodyOf(change, document, taxonomy, problems)
    problems.push(...protectedProblems(config, taxonomy, document, body))
    work.push({document, body})
  }
  if (problems.length > 0) throw new Error(problems.join('\n'))

  const entries: Entry[] = work.map(({document, body}) => ({
    id: document.id,
    title: document.title,
    before: Object.fromEntries(
      Object.keys(body).map((key) => [
        key,
        current(document, key as keyof Body),
      ])
    ),
    after: body,
    status: 'pending',
  }))
  const changed = entries.filter((entry) => Object.keys(entry.after).length > 0)
  const report = (entry: Entry) => ({
    id: entry.id,
    title: entry.title,
    changes: diff(taxonomy, entry.before, entry.after),
    ...(entry.status === 'pending' ? {} : {status: entry.status}),
    ...(entry.error === undefined ? {} : {error: entry.error}),
  })
  const unchanged = entries
    .filter((entry) => Object.keys(entry.after).length === 0)
    .map((entry) => entry.id)
  if (options.dryRun || changed.length === 0) {
    return {
      dry_run: options.dryRun,
      description: plan.description,
      documents: changed.map(report),
      unchanged,
    }
  }

  const batch: Batch = {
    id: newId(store),
    description: plan.description,
    started: store.now().toISOString(),
    entries: changed,
  }
  await save(store, batch)
  for (const entry of changed) {
    try {
      await client.request(
        'PATCH',
        `/api/documents/${entry.id}/`,
        JSON.stringify(entry.after)
      )
      entry.status = 'applied'
    } catch (error) {
      entry.status = 'failed'
      entry.error = (error as Error).message
    }
    await save(store, batch)
  }
  return {
    batch: batch.id,
    description: plan.description,
    documents: changed.map(report),
    unchanged,
    failed: changed.filter((entry) => entry.status === 'failed').length,
  }
}

/**
 * Puts back the old values of a batch. A document changed since the batch,
 * in one of the batch's fields, is left alone unless `force`. The undo is a
 * batch of its own.
 */
export async function undo(
  client: PaperlessClient,
  taxonomy: Taxonomy,
  store: Store,
  id: string,
  options: {force: boolean}
): Promise<Record<string, unknown>> {
  const batch = await load(store, id)
  if (batch.undone_by !== undefined) {
    throw new Error(`batch ${id} was already undone by ${batch.undone_by}`)
  }
  const reverse: Batch = {
    id: newId(store),
    description: `undo ${batch.id}: ${batch.description}`,
    started: store.now().toISOString(),
    undo_of: batch.id,
    entries: [],
  }
  for (const entry of batch.entries.filter((e) => e.status === 'applied')) {
    const document = await fetchDocument(client, entry.id)
    const now = Object.fromEntries(
      Object.keys(entry.after).map((key) => [
        key,
        current(document, key as keyof Body),
      ])
    )
    const drifted = Object.keys(entry.after).some((key) => {
      if (key !== 'tags') return !isDeepStrictEqual(now[key], entry.after[key])
      const sorted = (tags: unknown) =>
        [...(tags as number[])].sort((a, b) => a - b)
      return !isDeepStrictEqual(sorted(now[key]), sorted(entry.after[key]))
    })
    const back: Entry = {
      id: entry.id,
      title: document.title,
      before: now,
      after: entry.before,
      status: 'pending',
    }
    reverse.entries.push(back)
    if (drifted && !options.force) {
      back.status = 'drifted'
      back.error =
        'changed since the batch; pass --force to put the old values back anyway'
      continue
    }
    try {
      await client.request(
        'PATCH',
        `/api/documents/${entry.id}/`,
        JSON.stringify(entry.before)
      )
      back.status = 'applied'
    } catch (error) {
      back.status = 'failed'
      back.error = (error as Error).message
    }
  }
  await save(store, reverse)
  if (reverse.entries.some((entry) => entry.status === 'applied')) {
    batch.undone_by = reverse.id
    await save(store, batch)
  }
  return {
    batch: reverse.id,
    undo_of: batch.id,
    documents: reverse.entries.map((entry) => ({
      id: entry.id,
      title: entry.title,
      status: entry.status,
      changes: diff(taxonomy, entry.before, entry.after),
      ...(entry.error === undefined ? {} : {error: entry.error}),
    })),
  }
}

/** The saved batches, newest first. */
export async function batches(
  store: Store,
  limit: number
): Promise<Record<string, unknown>[]> {
  const dir = nodePath.join(store.dir, 'batches')
  const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const ids = files
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .sort()
    .reverse()
    .slice(0, limit)
  const list: Record<string, unknown>[] = []
  for (const id of ids) {
    const batch = await load(store, id)
    const count = (status: Entry['status']) =>
      batch.entries.filter((entry) => entry.status === status).length
    list.push({
      id: batch.id,
      description: batch.description,
      started: batch.started,
      applied: count('applied'),
      failed: count('failed'),
      ...(batch.undo_of === undefined ? {} : {undo_of: batch.undo_of}),
      ...(batch.undone_by === undefined ? {} : {undone_by: batch.undone_by}),
    })
  }
  return list
}
