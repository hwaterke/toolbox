import {randomBytes} from 'node:crypto'
import {mkdir, readdir, readFile, rename, writeFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import type {PaperlessClient} from '@hwaterke/paperless-client'
import {z} from 'zod'
import type {Config} from './config.ts'
import {
  DocumentRecord,
  fieldValue,
  nameOf,
  resolve,
  TITLE_MAX,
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
type Change = z.output<typeof Change>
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
type Key = keyof Body
const SCALARS = [
  'title',
  'created',
  'correspondent',
  'document_type',
  'storage_path',
] as const

const Entry = z.object({
  id: z.number().int(),
  title: z.string(),
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  // A batch's own write: pending, applied or failed. An undo's: also
  // drifted, refused (a protect rule) or unchanged (nothing to put back).
  status: z.enum([
    'pending',
    'applied',
    'failed',
    'drifted',
    'refused',
    'unchanged',
  ]),
  error: z.string().optional(),
  /** The undo batch that put this entry's old values back. */
  undone_by: z.string().optional(),
})
const Batch = z.object({
  id: z.string(),
  description: z.string(),
  started: z.string(),
  undo_of: z.string().optional(),
  entries: z.array(Entry),
})
type Batch = z.output<typeof Batch>
type Entry = z.output<typeof Entry>

export interface Store {
  dir: string
  now: () => Date
}

function batchFile(store: Store, id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new Error(`${id} is no batch id`)
  return nodePath.join(store.dir, 'batches', `${id}.json`)
}

/** Writes a batch whole or not at all: a crash never leaves half a file. */
async function save(store: Store, batch: Batch): Promise<void> {
  await mkdir(nodePath.join(store.dir, 'batches'), {recursive: true})
  const file = batchFile(store, batch.id)
  await writeFile(`${file}.tmp`, `${JSON.stringify(batch, null, 2)}\n`)
  await rename(`${file}.tmp`, file)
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

function current(document: DocumentRecord, key: Key): unknown {
  return key === 'created' ? document.created.slice(0, 10) : document[key]
}

const sortTags = (tags: unknown) =>
  [...(tags as number[])].sort((a, b) => a - b)
const fieldMap = (fields: unknown) =>
  new Map((fields as CustomFieldValue[]).map((f) => [f.field, f.value]))

/** Two values of one field, the same whatever the order of lists. */
function same(key: Key, a: unknown, b: unknown): boolean {
  if (key === 'tags') return isDeepStrictEqual(sortTags(a), sortTags(b))
  if (key === 'custom_fields') {
    const left = fieldMap(a)
    const right = fieldMap(b)
    return (
      left.size === right.size &&
      [...left].every(
        ([field, value]) =>
          right.has(field) && isDeepStrictEqual(right.get(field), value)
      )
    )
  }
  return isDeepStrictEqual(a, b)
}

/**
 * The PATCH body of one change, with only the fields that change. Unknown
 * names and wrong values are pushed to `problems`.
 */
function bodyOf(
  change: Change,
  document: DocumentRecord,
  taxonomy: Taxonomy,
  problems: string[]
): Body {
  const where = `document ${document.id}`
  const body: Body = {}
  const one = (
    kind: 'correspondents' | 'documentTypes' | 'storagePaths',
    value: string | number | null
  ) =>
    value === null ? null : (resolve(taxonomy, kind, value, problems) ?? null)
  if (change.title !== undefined) {
    if (change.title.length > TITLE_MAX) {
      problems.push(
        `${where}: the title is longer than ${TITLE_MAX} characters`
      )
    }
    body.title = change.title
  }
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
    body.tags = sortTags([...tags])
  }
  if (
    change.custom_fields !== undefined ||
    change.remove_custom_fields !== undefined
  ) {
    // A PATCH replaces the whole list: send the fields the document keeps.
    const values = fieldMap(document.custom_fields)
    for (const [name, raw] of Object.entries(change.custom_fields ?? {})) {
      const id = resolve(taxonomy, 'customFields', name, problems)
      const field = taxonomy.customFields.find((f) => f.id === id)
      if (field === undefined) continue
      const value = fieldValue(field, raw, problems, where)
      if (value !== undefined) values.set(field.id, value)
    }
    for (const name of change.remove_custom_fields ?? []) {
      const field = resolve(taxonomy, 'customFields', name, problems)
      if (field !== undefined) values.delete(field)
    }
    body.custom_fields = [...values].map(([field, value]) => ({field, value}))
  }
  for (const key of Object.keys(body) as Key[]) {
    if (same(key, current(document, key), body[key])) delete body[key]
  }
  return body
}

/**
 * The protect rules: the `when` field of a rule is never written here, and on
 * a document where it has a value, no field of the rule is either.
 */
function protectedProblems(
  config: Config,
  taxonomy: Taxonomy,
  document: DocumentRecord,
  body: Body
): string[] {
  if (body.custom_fields === undefined) return []
  const problems: string[] = []
  const before = fieldMap(document.custom_fields)
  const after = fieldMap(body.custom_fields)
  const changes = (id: number) =>
    before.has(id) !== after.has(id) ||
    !isDeepStrictEqual(before.get(id), after.get(id))
  const idOf = (name: string) =>
    taxonomy.customFields.find((field) => field.name === name)?.id
  for (const rule of config.protect) {
    const when = idOf(rule.when)
    if (when === undefined) continue
    const owned = before.get(when) != null
    for (const name of new Set([rule.when, ...(owned ? rule.fields : [])])) {
      const id = idOf(name)
      if (id !== undefined && changes(id)) {
        problems.push(
          name === rule.when
            ? `document ${document.id}: ${JSON.stringify(name)} is set by another tool only; leave it out`
            : `document ${document.id}: ${JSON.stringify(name)} is owned by another tool on documents with ${JSON.stringify(rule.when)}; leave it out`
        )
      }
    }
  }
  return problems
}

/** A field value in names, as reports print it. */
function readable(taxonomy: Taxonomy, key: string, value: unknown): unknown {
  switch (key) {
    case 'correspondent':
      return nameOf(taxonomy, 'correspondents', value as number | null)
    case 'document_type':
      return nameOf(taxonomy, 'documentTypes', value as number | null)
    case 'storage_path':
      return nameOf(taxonomy, 'storagePaths', value as number | null)
    case 'tags':
      return sortTags(value).map((tag) => nameOf(taxonomy, 'tags', tag))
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

function report(taxonomy: Taxonomy, entry: Entry) {
  return {
    id: entry.id,
    title: entry.title,
    ...(entry.status === 'pending' ? {} : {status: entry.status}),
    changes: diff(taxonomy, entry.before, entry.after),
    ...(entry.error === undefined ? {} : {error: entry.error}),
  }
}

function snapshot(document: DocumentRecord, body: Body) {
  return Object.fromEntries(
    Object.keys(body).map((key) => [key, current(document, key as Key)])
  )
}

/**
 * Checks a whole plan, then applies it document by document. Nothing is
 * written when any name or value is wrong, or a protected field would change.
 * Each document is read again just before its write, so a change made since
 * the check is kept; the old values are saved first, so `undo` can put them
 * back. `ok` is false when any write failed.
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
  const checked: {change: Change; entry: Entry}[] = []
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
    checked.push({
      change,
      entry: {
        id: document.id,
        title: document.title,
        before: snapshot(document, body),
        after: body,
        status: 'pending',
      },
    })
  }
  if (problems.length > 0) throw new Error(problems.join('\n'))

  const work = checked.filter(({entry}) => Object.keys(entry.after).length > 0)
  const unchanged = checked
    .filter(({entry}) => Object.keys(entry.after).length === 0)
    .map(({entry}) => entry.id)
  if (options.dryRun || work.length === 0) {
    return {
      ok: true,
      dry_run: options.dryRun,
      description: plan.description,
      documents: work.map(({entry}) => report(taxonomy, entry)),
      unchanged,
    }
  }

  const batch: Batch = {
    id: newId(store),
    description: plan.description,
    started: store.now().toISOString(),
    entries: work.map(({entry}) => entry),
  }
  await save(store, batch)
  for (const {change, entry} of work) {
    try {
      const fresh = await fetchDocument(client, entry.id)
      const late: string[] = []
      const body = bodyOf(change, fresh, taxonomy, late)
      late.push(...protectedProblems(config, taxonomy, fresh, body))
      if (late.length > 0) throw new Error(late.join('; '))
      entry.before = snapshot(fresh, body)
      entry.after = body
      if (Object.keys(body).length === 0) {
        entry.status = 'unchanged'
      } else {
        await save(store, batch)
        await client.request(
          'PATCH',
          `/api/documents/${entry.id}/`,
          JSON.stringify(body)
        )
        entry.status = 'applied'
      }
    } catch (error) {
      entry.status = 'failed'
      entry.error = (error as Error).message
    }
    await save(store, batch)
  }
  const failed = batch.entries.filter((e) => e.status === 'failed').length
  return {
    ok: failed === 0,
    batch: batch.id,
    description: plan.description,
    documents: batch.entries.map((entry) => report(taxonomy, entry)),
    unchanged,
    failed,
  }
}

/**
 * What putting one entry's old values back takes on the document as it is
 * now. Each field the entry changed is put back only where it still holds
 * the entry's new value; a field already back is left alone; any other value
 * is drift. Tags and custom fields are handled one by one, so changes made
 * since to other tags or fields are kept.
 */
function reversal(
  entry: Entry,
  document: DocumentRecord,
  force: boolean
): {body: Body; drifted: string[]} {
  const body: Body = {}
  const drifted: string[] = []
  const before = entry.before
  const after = entry.after
  for (const key of SCALARS) {
    if (!(key in after)) continue
    const now = current(document, key)
    if (same(key, now, before[key])) continue
    if (same(key, now, after[key]) || force) {
      Object.assign(body, {[key]: before[key]})
    } else drifted.push(key)
  }
  if ('tags' in after) {
    const old = new Set(sortTags(before['tags']))
    const next = new Set(sortTags(after['tags']))
    const added = [...next].filter((tag) => !old.has(tag))
    const removed = [...old].filter((tag) => !next.has(tag))
    const now = new Set(document.tags)
    const stillApplied =
      added.every((tag) => now.has(tag)) &&
      removed.every((tag) => !now.has(tag))
    const alreadyBack =
      added.every((tag) => !now.has(tag)) &&
      removed.every((tag) => now.has(tag))
    if (!alreadyBack) {
      if (stillApplied || force) {
        for (const tag of added) now.delete(tag)
        for (const tag of removed) now.add(tag)
        body.tags = sortTags([...now])
      } else drifted.push('tags')
    }
  }
  if ('custom_fields' in after) {
    const old = fieldMap(before['custom_fields'])
    const next = fieldMap(after['custom_fields'])
    const now = fieldMap(document.custom_fields)
    const holds = (map: Map<number, unknown>, id: number) =>
      now.has(id) === map.has(id) && isDeepStrictEqual(now.get(id), map.get(id))
    let touched = false
    const changed = [...new Set([...old.keys(), ...next.keys()])].filter(
      (id) =>
        old.has(id) !== next.has(id) ||
        !isDeepStrictEqual(old.get(id), next.get(id))
    )
    for (const id of changed) {
      if (holds(old, id)) continue // already back
      if (!holds(next, id) && !force) {
        drifted.push(`custom field ${id}`)
        continue
      }
      touched = true
      if (old.has(id)) now.set(id, old.get(id))
      else now.delete(id)
    }
    if (touched) {
      body.custom_fields = [...now].map(([field, value]) => ({field, value}))
    }
  }
  return {body, drifted}
}

/**
 * Puts back the old values of a batch, entry by entry, on the documents as
 * they are now. A document with drift is left alone unless `force`; the
 * protect rules hold even then. Entries already undone are skipped, so an
 * undo can be run again to finish one cut short. The undo is a batch of its
 * own. `ok` is false when any entry was not put back.
 */
export async function undo(
  client: PaperlessClient,
  taxonomy: Taxonomy,
  config: Config,
  store: Store,
  id: string,
  options: {force: boolean}
): Promise<Record<string, unknown>> {
  const batch = await load(store, id)
  // Failed and pending entries too: their write may have landed anyway.
  const open = batch.entries.filter(
    (entry) =>
      entry.undone_by === undefined &&
      ['applied', 'failed', 'pending'].includes(entry.status) &&
      Object.keys(entry.after).length > 0
  )
  if (open.length === 0) {
    throw new Error(`batch ${id} has nothing left to undo`)
  }
  const reverse: Batch = {
    id: newId(store),
    description: `undo ${batch.id}: ${batch.description}`,
    started: store.now().toISOString(),
    undo_of: batch.id,
    entries: [],
  }
  for (const entry of open) {
    const back: Entry = {
      id: entry.id,
      title: entry.title,
      before: {},
      after: {},
      status: 'pending',
    }
    reverse.entries.push(back)
    try {
      const document = await fetchDocument(client, entry.id)
      back.title = document.title
      const {body, drifted} = reversal(entry, document, options.force)
      back.before = snapshot(document, body)
      back.after = body
      const guarded = protectedProblems(config, taxonomy, document, body)
      if (drifted.length > 0) {
        back.status = 'drifted'
        back.error = `changed since the batch: ${drifted.join(', ')}; make a new plan for this document`
      } else if (guarded.length > 0) {
        back.status = 'refused'
        back.error = guarded.join('; ')
      } else if (Object.keys(body).length === 0) {
        back.status = 'unchanged'
        entry.undone_by = reverse.id
      } else {
        await save(store, reverse)
        await client.request(
          'PATCH',
          `/api/documents/${entry.id}/`,
          JSON.stringify(body)
        )
        back.status = 'applied'
        entry.undone_by = reverse.id
      }
    } catch (error) {
      back.status = 'failed'
      back.error = (error as Error).message
    }
    await save(store, reverse)
    await save(store, batch)
  }
  const left = reverse.entries.filter(
    (entry) => !['applied', 'unchanged'].includes(entry.status)
  ).length
  return {
    ok: left === 0,
    batch: reverse.id,
    undo_of: batch.id,
    documents: reverse.entries.map((entry) => report(taxonomy, entry)),
    not_undone: left,
  }
}

/** The saved batches, newest first. A file that cannot be read is listed with its error. */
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
    try {
      const batch = await load(store, id)
      const count = (status: Entry['status']) =>
        batch.entries.filter((entry) => entry.status === status).length
      list.push({
        id: batch.id,
        description: batch.description,
        started: batch.started,
        applied: count('applied'),
        failed: count('failed'),
        undone: batch.entries.filter((e) => e.undone_by !== undefined).length,
        ...(batch.undo_of === undefined ? {} : {undo_of: batch.undo_of}),
      })
    } catch (error) {
      list.push({id, error: (error as Error).message})
    }
  }
  return list
}
