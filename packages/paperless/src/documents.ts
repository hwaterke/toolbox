import {createHash} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {Page, type PaperlessClient} from '@hwaterke/paperless-client'
import {z} from 'zod'
import {
  DOCUMENT_FIELDS,
  DocumentRecord,
  describe,
  fieldValue,
  resolve,
  TITLE_MAX,
  type Taxonomy,
} from './taxonomy.ts'

export interface SearchOptions {
  query?: string
  /** Extra list filters, as `key=value`, such as `tags__id__all=3`. */
  filters: string[]
  sort?: string
  limit: number
  page: number
}

/** One page of documents, metadata only: never their text. */
export async function search(
  client: PaperlessClient,
  taxonomy: Taxonomy,
  options: SearchOptions
): Promise<Record<string, unknown>> {
  const params = new URLSearchParams()
  if (options.query !== undefined) params.set('query', options.query)
  for (const filter of options.filters) {
    const at = filter.indexOf('=')
    if (at < 1) {
      throw new Error(
        `--filter ${JSON.stringify(filter)} is not key=value, like tags__id__all=3`
      )
    }
    params.append(filter.slice(0, at), filter.slice(at + 1))
  }
  if (options.sort !== undefined) params.set('ordering', options.sort)
  params.set('page', String(options.page))
  params.set('page_size', String(options.limit))
  params.set('fields', DOCUMENT_FIELDS.join(','))
  const answer = Page(DocumentRecord).parse(
    await client.request('GET', `/api/documents/?${params}`)
  )
  return {
    count: answer.count,
    page: options.page,
    more: answer.next !== null,
    results: answer.results.map((document) => describe(taxonomy, document)),
  }
}

export interface ShowOptions {
  content: boolean
  maxChars: number
  offset: number
  notes: boolean
}

/**
 * One document. Its OCR text only when asked, one slice at a time, so a long
 * document does not flood the reader: `next_offset` says where the next
 * slice starts, and is null after the last one.
 */
export async function show(
  client: PaperlessClient,
  taxonomy: Taxonomy,
  id: number,
  options: ShowOptions
): Promise<Record<string, unknown>> {
  const document = DocumentRecord.extend({content: z.string()}).parse(
    await client.request('GET', `/api/documents/${id}/`)
  )
  const shown: Record<string, unknown> = {
    ...describe(taxonomy, document),
    content_length: document.content.length,
  }
  if (options.content) {
    const end = Math.min(
      document.content.length,
      options.offset + options.maxChars
    )
    shown['content_offset'] = options.offset
    shown['next_offset'] = end < document.content.length ? end : null
    shown['content'] = document.content.slice(options.offset, end)
  }
  if (options.notes) {
    shown['notes'] = await client.request('GET', `/api/documents/${id}/notes/`)
  }
  return shown
}

/**
 * Saves a document's file: the archived PDF, or with `original` the file as
 * it was uploaded. An existing file is only replaced with `force`.
 */
export async function download(
  client: PaperlessClient,
  id: number,
  output: string,
  options: {original: boolean; force: boolean}
): Promise<Record<string, unknown>> {
  const query = options.original ? '?original=true' : ''
  const response = await client.raw(
    'GET',
    `/api/documents/${id}/download/${query}`
  )
  const bytes = Buffer.from(await response.arrayBuffer())
  await writeFile(output, bytes, {flag: options.force ? 'w' : 'wx'}).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') {
        throw new Error(`${output} exists; pass --force to replace it`)
      }
      throw error
    }
  )
  return {
    id,
    path: nodePath.resolve(output),
    bytes: bytes.length,
    content_type: response.headers.get('content-type'),
  }
}

export interface UploadOptions {
  title?: string
  created?: string
  correspondent?: string
  documentType?: string
  storagePath?: string
  /** When given, the document ends with exactly these tags: no inbox tag. */
  tags?: string[]
  /** `Name=value`, by custom field name. */
  fields: string[]
  /** Custom fields only another tool may set, by name. */
  reserved: string[]
  /** The user id the new document gets as owner, in place of the uploader. */
  owner?: number
}

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.eml': 'message/rfc822',
}

/**
 * Uploads a file with its metadata, waits for Paperless to consume it, and
 * returns the new document. A file Paperless already has, by checksum, is
 * refused before anything is sent. Every name is checked before the upload.
 */
export async function upload(
  client: PaperlessClient,
  taxonomy: Taxonomy,
  file: string,
  options: UploadOptions
): Promise<Record<string, unknown>> {
  const problems: string[] = []
  const ids = {
    correspondent: optional(
      taxonomy,
      'correspondents',
      options.correspondent,
      problems
    ),
    documentType: optional(
      taxonomy,
      'documentTypes',
      options.documentType,
      problems
    ),
    storagePath: optional(
      taxonomy,
      'storagePaths',
      options.storagePath,
      problems
    ),
    tags: options.tags?.map((tag) => resolve(taxonomy, 'tags', tag, problems)),
  }
  const fields = new Map<number, unknown>()
  for (const entry of options.fields) {
    const at = entry.indexOf('=')
    if (at < 1) {
      problems.push(`--field ${JSON.stringify(entry)} is not Name=value`)
      continue
    }
    const name = entry.slice(0, at)
    const id = resolve(taxonomy, 'customFields', name, problems)
    const field = taxonomy.customFields.find((f) => f.id === id)
    if (field === undefined) continue
    if (options.reserved.includes(field.name)) {
      problems.push(
        `--field ${JSON.stringify(field.name)}: another tool sets this field; leave it out`
      )
      continue
    }
    const value = fieldValue(field, entry.slice(at + 1), problems, '--field')
    if (value !== undefined) fields.set(field.id, value)
  }
  if (options.title !== undefined && options.title.length > TITLE_MAX) {
    problems.push(`--title is longer than ${TITLE_MAX} characters`)
  }
  if (
    options.created !== undefined &&
    !/^\d{4}-\d{2}-\d{2}$/.test(options.created)
  ) {
    problems.push(`--created takes a date like 2026-12-31`)
  }
  if (problems.length > 0) throw new Error(problems.join('\n'))

  const bytes = await readFile(file)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const existing = Page(
    z.object({id: z.number().int(), title: z.string()})
  ).parse(
    await client.request(
      'GET',
      `/api/documents/?${new URLSearchParams({checksum__iexact: sha256, fields: 'id,title'})}`
    )
  )
  const [twin] = existing.results
  if (twin !== undefined) {
    throw new Error(
      `paperless already has ${nodePath.basename(file)}: document ${twin.id}, ${JSON.stringify(twin.title)}`
    )
  }

  const name = nodePath.basename(file)
  const form = new FormData()
  form.append(
    'document',
    new Blob([new Uint8Array(bytes)], {
      type:
        MIME[nodePath.extname(name).toLowerCase()] ??
        'application/octet-stream',
    }),
    name
  )
  if (options.title !== undefined) form.append('title', options.title)
  if (options.created !== undefined) form.append('created', options.created)
  if (ids.correspondent !== undefined) {
    form.append('correspondent', String(ids.correspondent))
  }
  if (ids.documentType !== undefined) {
    form.append('document_type', String(ids.documentType))
  }
  if (ids.storagePath !== undefined) {
    form.append('storage_path', String(ids.storagePath))
  }
  for (const tag of ids.tags ?? []) form.append('tags', String(tag))
  if (fields.size > 0) {
    form.append('custom_fields', JSON.stringify(Object.fromEntries(fields)))
  }
  const task = z
    .string()
    .parse(await client.request('POST', '/api/documents/post_document/', form))
  const id = await client.waitForTask(task, name)
  // Consuming adds the inbox tags whatever the upload says, and makes the
  // uploader the owner; set both again.
  const after: Record<string, unknown> = {}
  if (ids.tags !== undefined) after['tags'] = ids.tags
  if (options.owner !== undefined) after['owner'] = options.owner
  if (Object.keys(after).length > 0) {
    await client.request(
      'PATCH',
      `/api/documents/${id}/`,
      JSON.stringify(after)
    )
  }
  const document = DocumentRecord.parse(
    await client.request('GET', `/api/documents/${id}/`)
  )
  return describe(taxonomy, document)
}

function optional(
  taxonomy: Taxonomy,
  kind: 'correspondents' | 'documentTypes' | 'storagePaths',
  name: string | undefined,
  problems: string[]
): number | undefined {
  return name === undefined
    ? undefined
    : resolve(taxonomy, kind, name, problems)
}
