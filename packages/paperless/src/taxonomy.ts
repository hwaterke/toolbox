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
 * The id of a name, or of an id given as a number. A string is a name first:
 * the exact name, then one that differs only in case, and only then an id
 * written in digits, so a tag named "2024" is never the tag with id 2024.
 * Unknown names are pushed to `problems`, so that every one is reported at
 * once.
 */
export function resolve(
  taxonomy: Taxonomy,
  kind: Kind,
  nameOrId: string | number,
  problems: string[]
): number | undefined {
  const items: {id: number; name: string}[] = taxonomy[kind]
  if (typeof nameOrId === 'number') {
    if (items.some((item) => item.id === nameOrId)) return nameOrId
    problems.push(`paperless has no ${WHAT[kind].label} with id ${nameOrId}`)
    return undefined
  }
  const exact = items.find((item) => item.name === nameOrId)
  if (exact !== undefined) return exact.id
  const folded = items.filter(
    (item) => item.name.toLowerCase() === nameOrId.toLowerCase()
  )
  if (folded.length === 1 && folded[0] !== undefined) return folded[0].id
  if (/^\d+$/.test(nameOrId)) {
    const id = Number(nameOrId)
    if (items.some((item) => item.id === id)) return id
  }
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

/** Paperless's limit on a title. */
export const TITLE_MAX = 128

/**
 * A custom field value checked against the field's data type, and converted
 * to what the API takes. A string from the command line becomes a number for
 * a number field, and stays a string for a text field ("0012" stays "0012").
 * `null` clears the value. A wrong value is pushed to `problems`.
 */
export function fieldValue(
  field: Taxonomy['customFields'][number],
  raw: unknown,
  problems: string[],
  where: string
): unknown {
  if (raw === null) return null
  const fail = (what: string) => {
    problems.push(
      `${where}: ${JSON.stringify(field.name)} is a ${field.data_type} field and takes ${what}, not ${JSON.stringify(raw)}`
    )
    return undefined
  }
  const text = typeof raw === 'string' ? raw.trim() : undefined
  switch (field.data_type) {
    case 'string':
    case 'longtext':
    case 'url':
      return typeof raw === 'string' || typeof raw === 'number'
        ? String(raw)
        : fail('text')
    case 'monetary':
      if (typeof raw === 'number') return raw.toFixed(2)
      return text !== undefined && /^([A-Z]{3})?-?\d+(\.\d{1,2})?$/.test(text)
        ? text
        : fail('an amount like EUR12.50')
    case 'integer': {
      const value = typeof raw === 'number' ? raw : Number(text)
      return text === '' || !Number.isInteger(value)
        ? fail('a whole number')
        : value
    }
    case 'float': {
      const value = typeof raw === 'number' ? raw : Number(text)
      return text === '' || !Number.isFinite(value) ? fail('a number') : value
    }
    case 'boolean':
      if (typeof raw === 'boolean') return raw
      return text === 'true'
        ? true
        : text === 'false'
          ? false
          : fail('true or false')
    case 'date':
      return text !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(text)
        ? text
        : fail('a date like 2026-12-31')
    case 'documentlink': {
      let value: unknown = raw
      if (text !== undefined) {
        try {
          value = JSON.parse(text) as unknown
        } catch {
          return fail('document ids, like [12, 34]')
        }
      }
      if (typeof value === 'number') value = [value]
      return Array.isArray(value) &&
        value.every((id) => typeof id === 'number' && Number.isInteger(id))
        ? value
        : fail('document ids, like [12, 34]')
    }
    case 'select': {
      const options = z
        .object({
          select_options: z.array(
            z.object({id: z.string(), label: z.string()})
          ),
        })
        .safeParse(field.extra_data)
      const list = options.success ? options.data.select_options : []
      const key =
        typeof raw === 'string' || typeof raw === 'number'
          ? String(raw)
          : undefined
      const found = list.find(
        (option) => option.id === key || option.label === key
      )
      return found !== undefined
        ? found.id
        : fail(`one of ${list.map((option) => option.label).join(', ')}`)
    }
    default:
      return raw
  }
}
