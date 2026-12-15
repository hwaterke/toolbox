import type {PaperlessClient} from '@hwaterke/paperless-client'
import {z} from 'zod'

const Matching = {
  matching_algorithm: z.number().int().optional(),
  match: z.string().optional(),
  is_insensitive: z.boolean().optional(),
}
const Item = z.object({
  id: z.number().int(),
  name: z.string(),
  document_count: z.number().int().optional(),
  ...Matching,
})
const Tag = Item.extend({
  is_inbox_tag: z.boolean().optional(),
  parent: z.number().int().nullish(),
})
const StoragePath = Item.extend({path: z.string()})
const CustomField = z.object({
  id: z.number().int(),
  name: z.string(),
  data_type: z.string(),
  document_count: z.number().int().optional(),
  extra_data: z.unknown().optional(),
})

export type Item = z.output<typeof Item>

export interface Taxonomy {
  tags: z.output<typeof Tag>[]
  correspondents: Item[]
  documentTypes: Item[]
  storagePaths: z.output<typeof StoragePath>[]
  customFields: z.output<typeof CustomField>[]
}

export type Kind = keyof Taxonomy

const WHAT: Record<Kind, {label: string; endpoint: string}> = {
  tags: {label: 'tag', endpoint: 'tags'},
  correspondents: {label: 'correspondent', endpoint: 'correspondents'},
  documentTypes: {label: 'document type', endpoint: 'document_types'},
  storagePaths: {label: 'storage path', endpoint: 'storage_paths'},
  customFields: {label: 'custom field', endpoint: 'custom_fields'},
}

export async function loadTaxonomy(client: PaperlessClient): Promise<Taxonomy> {
  const [tags, correspondents, documentTypes, storagePaths, customFields] =
    await Promise.all([
      client.all('tags', Tag),
      client.all('correspondents', Item),
      client.all('document_types', Item),
      client.all('storage_paths', StoragePath),
      client.all('custom_fields', CustomField),
    ])
  return {tags, correspondents, documentTypes, storagePaths, customFields}
}

/**
 * The id of a name, or of an id written as a number. An exact name wins over
 * one that differs only in case. Unknown names are pushed to `problems`, so
 * that every one is reported at once.
 */
export function resolve(
  taxonomy: Taxonomy,
  kind: Kind,
  nameOrId: string | number,
  problems: string[]
): number | undefined {
  const items: {id: number; name: string}[] = taxonomy[kind]
  if (typeof nameOrId === 'number' || /^\d+$/.test(nameOrId)) {
    const id = Number(nameOrId)
    if (items.some((item) => item.id === id)) return id
    problems.push(`paperless has no ${WHAT[kind].label} with id ${id}`)
    return undefined
  }
  const exact = items.find((item) => item.name === nameOrId)
  if (exact !== undefined) return exact.id
  const folded = items.filter(
    (item) => item.name.toLowerCase() === nameOrId.toLowerCase()
  )
  if (folded.length === 1 && folded[0] !== undefined) return folded[0].id
  problems.push(
    `paperless has no ${WHAT[kind].label} ${JSON.stringify(nameOrId)}; create it first, after a yes: paperless api POST ${WHAT[kind].endpoint}/ --json '{"name": ${JSON.stringify(nameOrId)}}'`
  )
  return undefined
}

/** The name of an id, or `#<id>` when Paperless has no such item. */
export function nameOf(
  taxonomy: Taxonomy,
  kind: Kind,
  id: number | null | undefined
): string | null {
  if (id == null) return null
  const items: {id: number; name: string}[] = taxonomy[kind]
  return items.find((item) => item.id === id)?.name ?? `#${id}`
}

export const CustomFieldValue = z.object({
  field: z.number().int(),
  value: z.unknown(),
})
export type CustomFieldValue = z.output<typeof CustomFieldValue>

/** A document as the API answers it, with the fields this CLI reads. */
export const DocumentRecord = z.looseObject({
  id: z.number().int(),
  title: z.string(),
  created: z.string(),
  correspondent: z.number().int().nullable(),
  document_type: z.number().int().nullable(),
  storage_path: z.number().int().nullable(),
  tags: z.array(z.number().int()),
  custom_fields: z.array(CustomFieldValue),
})
export type DocumentRecord = z.output<typeof DocumentRecord>

export const DOCUMENT_FIELDS = [
  'id',
  'title',
  'created',
  'correspondent',
  'document_type',
  'storage_path',
  'tags',
  'custom_fields',
  'original_file_name',
  'added',
  'page_count',
  'mime_type',
  'notes',
]

/** A document with names in place of ids, as the commands print it. */
export function describe(
  taxonomy: Taxonomy,
  document: DocumentRecord
): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const {field, value} of document.custom_fields) {
    fields[nameOf(taxonomy, 'customFields', field) ?? `#${field}`] = value
  }
  const notes = document['notes']
  return {
    id: document.id,
    title: document.title,
    created: document.created.slice(0, 10),
    correspondent: nameOf(taxonomy, 'correspondents', document.correspondent),
    document_type: nameOf(taxonomy, 'documentTypes', document.document_type),
    storage_path: nameOf(taxonomy, 'storagePaths', document.storage_path),
    tags: document.tags.map((tag) => nameOf(taxonomy, 'tags', tag)),
    custom_fields: fields,
    ...pick(document, [
      'original_file_name',
      'added',
      'page_count',
      'mime_type',
    ]),
    ...(Array.isArray(notes) ? {notes: notes.length} : {}),
  }
}

function pick(
  record: Record<string, unknown>,
  keys: string[]
): Record<string, unknown> {
  return Object.fromEntries(
    keys
      .filter((key) => record[key] !== undefined)
      .map((key) => [key, record[key]])
  )
}

/** The taxonomy as `paperless taxonomy` prints it: names, counts, rules. */
export function summarize(taxonomy: Taxonomy): Record<string, unknown> {
  const matching = (item: Item) =>
    item.matching_algorithm === undefined
      ? {}
      : {
          matching:
            MATCHING[item.matching_algorithm] ?? item.matching_algorithm,
          ...(item.match ? {match: item.match} : {}),
        }
  return {
    tags: taxonomy.tags.map((tag) => ({
      id: tag.id,
      name: tag.name,
      documents: tag.document_count,
      ...(tag.is_inbox_tag ? {inbox: true} : {}),
      ...(tag.parent == null
        ? {}
        : {parent: nameOf(taxonomy, 'tags', tag.parent)}),
      ...matching(tag),
    })),
    correspondents: taxonomy.correspondents.map((item) => ({
      id: item.id,
      name: item.name,
      documents: item.document_count,
      ...matching(item),
    })),
    document_types: taxonomy.documentTypes.map((item) => ({
      id: item.id,
      name: item.name,
      documents: item.document_count,
      ...matching(item),
    })),
    storage_paths: taxonomy.storagePaths.map((item) => ({
      id: item.id,
      name: item.name,
      documents: item.document_count,
      path: item.path,
      ...matching(item),
    })),
    custom_fields: taxonomy.customFields.map((field) => ({
      id: field.id,
      name: field.name,
      type: field.data_type,
      documents: field.document_count,
    })),
  }
}

/** Paperless's matching algorithms, by number. */
const MATCHING: Record<number, string> = {
  0: 'none',
  1: 'any word',
  2: 'all words',
  3: 'exact',
  4: 'regex',
  5: 'fuzzy',
  6: 'auto',
}
