import {PaperlessClient} from '@hwaterke/paperless-client'
import {z} from 'zod'
import type {Config} from './config.ts'

const Named = z.object({id: z.number().int(), name: z.string()})
const CustomFieldDefinition = Named.extend({data_type: z.string()})

const CustomFieldValue = z.object({
  field: z.number().int(),
  value: z.unknown(),
})
export type CustomFieldValue = z.output<typeof CustomFieldValue>

const DocumentRecord = z
  .object({
    id: z.number().int(),
    title: z.string(),
    correspondent: z.number().int().nullable(),
    document_type: z.number().int().nullable(),
    storage_path: z.number().int().nullable(),
    tags: z.array(z.number().int()),
    created: z.string(),
    custom_fields: z.array(CustomFieldValue),
    content: z.string().optional(),
  })
  .transform((record) => ({
    id: record.id,
    title: record.title,
    correspondent: record.correspondent ?? undefined,
    documentType: record.document_type ?? undefined,
    storagePath: record.storage_path ?? undefined,
    tags: record.tags,
    // `2026-03-02`, or a timestamp in older answers.
    created: record.created.slice(0, 10),
    customFields: record.custom_fields,
    content: record.content,
  }))
/** A document. `content`, its OCR text, is only read by `candidates`. */
export type PaperlessDocument = z.output<typeof DocumentRecord>

const DOCUMENT_FIELDS = [
  'id',
  'title',
  'correspondent',
  'document_type',
  'storage_path',
  'tags',
  'created',
  'custom_fields',
]

/** The ids of every name in `config.yaml`, resolved in Paperless. */
export interface Schema {
  documentTypes: {invoice: number; creditNote: number; eInvoice: number}
  customFields: {odooId: number; amount: number; eInvoice: number}
  tags: {company: number; peppol: number}
  storagePaths: {purchase: number; sales: number}
  /** Every correspondent, by name. */
  correspondents: Map<string, number>
}

/** The data type each configured custom field must have. */
const FIELD_TYPES = {
  odooId: 'integer',
  amount: 'monetary',
  eInvoice: 'documentlink',
} as const

export interface Upload {
  file: {name: string; bytes: Buffer}
  title: string
  created: string
  correspondent: number
  documentType: number
  storagePath: number
  tags: number[]
  /** By custom field id. */
  customFields: Map<number, unknown>
}

/** What `update` may change. Absent keys are left alone. */
export interface Changes {
  title?: string
  created?: string
  correspondent?: number
  documentType?: number
  storagePath?: number
  tags?: number[]
  /** By custom field id; merged into the document's other fields (T8). */
  customFields?: Map<number, unknown>
}

export interface PaperlessOptions {
  url: string
  token: string
  fetch?: typeof fetch
  /** Waits between two polls of an upload task. */
  sleep?: (ms: number) => Promise<void>
  pollInterval?: number
  pollTimeout?: number
}

/** A client for the Paperless-ngx REST API. */
export class Paperless {
  readonly #client: PaperlessClient

  constructor(options: PaperlessOptions) {
    this.#client = new PaperlessClient(options)
  }

  /**
   * Resolves every name the config gives to its id. Every name Paperless
   * does not have is reported at once, with where to fix it.
   */
  async schema(config: Config, configFile: string): Promise<Schema> {
    const [documentTypes, customFields, tags, storagePaths, correspondents] =
      await Promise.all([
        this.#client.all('document_types', Named),
        this.#client.all('custom_fields', CustomFieldDefinition),
        this.#client.all('tags', Named),
        this.#client.all('storage_paths', Named),
        this.#client.all('correspondents', Named),
      ])
    const problems: string[] = []
    const pick = <K extends string, T extends {id: number; name: string}>(
      section: string,
      what: string,
      names: Record<K, string>,
      existing: T[],
      check?: (key: K, found: T) => string | undefined
    ): Record<K, number> => {
      const ids = {} as Record<K, number>
      for (const key of Object.keys(names) as K[]) {
        const name = names[key]
        const found = existing.find((item) => item.name === name)
        if (found === undefined) {
          problems.push(
            `paperless has no ${what} ${JSON.stringify(name)}; create it in Paperless, or fix ${section}.${key} in ${configFile}`
          )
          continue
        }
        const problem = check?.(key, found)
        if (problem !== undefined) problems.push(problem)
        ids[key] = found.id
      }
      return ids
    }
    const schema: Schema = {
      documentTypes: pick(
        'documentTypes',
        'document type',
        config.documentTypes,
        documentTypes
      ),
      customFields: pick(
        'customFields',
        'custom field',
        config.customFields,
        customFields,
        (key, found) =>
          found.data_type === FIELD_TYPES[key]
            ? undefined
            : `paperless custom field ${JSON.stringify(found.name)} is ${found.data_type}; it must be ${FIELD_TYPES[key]}`
      ),
      tags: pick('tags', 'tag', config.tags, tags),
      storagePaths: pick(
        'storagePaths',
        'storage path',
        config.storagePaths,
        storagePaths
      ),
      correspondents: new Map(correspondents.map(({id, name}) => [name, id])),
    }
    for (const name of new Set(config.correspondents.values())) {
      if (!schema.correspondents.has(name)) {
        problems.push(
          `paperless has no correspondent ${JSON.stringify(name)}; create it in Paperless, or fix correspondents in ${configFile}`
        )
      }
    }
    if (problems.length > 0) throw new Error(problems.join('\n'))
    return schema
  }

  /** The documents whose custom field `field` holds `odooId`. */
  byOdooId(field: number, odooId: number): Promise<PaperlessDocument[]> {
    return this.#documents({
      custom_field_query: JSON.stringify([field, 'exact', odooId]),
    })
  }

  /**
   * The ids that the document-link field `field` points to, on any document,
   * but that are no document: deleted, or in the trash (T13). Two lookups,
   * whatever the number of links.
   */
  async missingLinkTargets(field: number): Promise<Set<number>> {
    const linking = await this.#documents({
      custom_field_query: JSON.stringify([field, 'exists', true]),
    })
    const targets = new Set<number>()
    for (const document of linking) {
      for (const instance of document.customFields) {
        if (instance.field !== field || !Array.isArray(instance.value)) continue
        for (const id of instance.value) {
          if (typeof id === 'number') targets.add(id)
        }
      }
    }
    if (targets.size === 0) return new Set()
    const found = await this.#client.all(
      'documents',
      z.object({id: z.number().int()}),
      {
        id__in: [...targets].join(','),
        fields: 'id',
      }
    )
    const existing = new Set(found.map((document) => document.id))
    return new Set([...targets].filter((id) => !existing.has(id)))
  }

  /** The documents whose original file has this SHA-256 (T5). */
  byChecksum(sha256: string): Promise<PaperlessDocument[]> {
    return this.#documents({checksum__iexact: sha256})
  }

  /**
   * The documents of a correspondent and of one of `types`, with their OCR
   * text; with `contains`, only those whose text contains it.
   */
  candidates(query: {
    correspondent: number
    types: number[]
    contains?: string
  }): Promise<PaperlessDocument[]> {
    return this.#documents(
      {
        correspondent__id: String(query.correspondent),
        document_type__id__in: query.types.join(','),
        ...(query.contains === undefined
          ? {}
          : {content__icontains: query.contains}),
      },
      true
    )
  }

  /**
   * Uploads a document with its metadata, waits for Paperless to consume it
   * and returns its id (T7). Its tags are then set again to exactly the
   * ones asked, as consuming adds the inbox tags (T12).
   */
  async upload(upload: Upload): Promise<number> {
    const form = new FormData()
    form.append(
      'document',
      new Blob([new Uint8Array(upload.file.bytes)], {type: 'application/pdf'}),
      upload.file.name
    )
    form.append('title', upload.title)
    form.append('created', upload.created)
    form.append('correspondent', String(upload.correspondent))
    form.append('document_type', String(upload.documentType))
    form.append('storage_path', String(upload.storagePath))
    for (const tag of upload.tags) form.append('tags', String(tag))
    form.append(
      'custom_fields',
      JSON.stringify(Object.fromEntries(upload.customFields))
    )
    const task = z
      .string()
      .parse(
        await this.#client.request(
          'POST',
          '/api/documents/post_document/',
          form
        )
      )
    const id = await this.#client.waitForTask(task, upload.file.name)
    await this.#client.request(
      'PATCH',
      `/api/documents/${id}/`,
      JSON.stringify({tags: upload.tags})
    )
    return id
  }

  /**
   * Changes a document. The custom fields given are merged into the ones it
   * already has, and the whole list is sent, so a `PATCH` that replaces the
   * list keeps the others (T8).
   */
  async update(document: PaperlessDocument, changes: Changes): Promise<void> {
    const body: Record<string, unknown> = {}
    if (changes.title !== undefined) body['title'] = changes.title
    if (changes.created !== undefined) body['created'] = changes.created
    if (changes.correspondent !== undefined) {
      body['correspondent'] = changes.correspondent
    }
    if (changes.documentType !== undefined) {
      body['document_type'] = changes.documentType
    }
    if (changes.storagePath !== undefined) {
      body['storage_path'] = changes.storagePath
    }
    if (changes.tags !== undefined) body['tags'] = changes.tags
    if (changes.customFields !== undefined) {
      const values = new Map(
        document.customFields.map(({field, value}) => [field, value])
      )
      for (const [field, value] of changes.customFields) {
        values.set(field, value)
      }
      body['custom_fields'] = [...values].map(([field, value]) => ({
        field,
        value,
      }))
    }
    if (Object.keys(body).length === 0) return
    await this.#client.request(
      'PATCH',
      `/api/documents/${document.id}/`,
      JSON.stringify(body)
    )
  }

  #documents(
    query: Record<string, string>,
    withContent = false
  ): Promise<PaperlessDocument[]> {
    return this.#client.all('documents', DocumentRecord, {
      ...query,
      fields: [...DOCUMENT_FIELDS, ...(withContent ? ['content'] : [])].join(
        ','
      ),
    })
  }
}
