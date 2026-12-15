import {mkdir, readFile, writeFile} from 'node:fs/promises'
import nodePath from 'node:path'
import type {Method, PaperlessClient} from '@hwaterke/paperless-client'
import {z} from 'zod'

const METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])

export function method(text: string): Method {
  const upper = text.toUpperCase()
  if (!METHODS.has(upper)) {
    throw new Error(
      `${text} is no HTTP method; use GET, POST, PATCH, PUT or DELETE`
    )
  }
  return upper as Method
}

/**
 * `/api/documents/12/` from `documents/12`, `/documents/12/` or
 * `/api/documents/12/`. A query string is kept, after the trailing slash.
 */
export function apiPath(path: string): string {
  const [route = '', query] = path.split(/\?(.*)/s, 2)
  let clean = route.replace(/^\/+/, '').replace(/^api\/+/, '')
  if (clean.split('/').some((part) => part === '..' || part === '.')) {
    throw new Error(
      `${path}: . and .. are not allowed; the CLI reaches /api/ only`
    )
  }
  if (!clean.endsWith('/')) clean += '/'
  return `/api/${clean}${query === undefined ? '' : `?${query}`}`
}

/**
 * Replaces the OCR text of every document in an answer with its length, so a
 * plain GET never floods the reader with untrusted text. `paperless doc
 * --content` reads it in slices.
 */
export function withoutContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutContent)
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const content = record['content']
  if (typeof content === 'string' && typeof record['id'] === 'number') {
    return {
      ...record,
      content: `[${content.length} characters left out; paperless doc ${record['id']} --content reads them]`,
    }
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [key, withoutContent(item)])
  )
}

/**
 * Any call to the REST API. With `all`, a GET of a list follows every page
 * and returns the items. Document text is left out unless `content`.
 */
export async function call(
  client: PaperlessClient,
  verb: Method,
  path: string,
  options: {json?: string; all: boolean; content: boolean}
): Promise<unknown> {
  const answer = await send(client, verb, path, options)
  return options.content ? answer : withoutContent(answer)
}

async function send(
  client: PaperlessClient,
  verb: Method,
  path: string,
  options: {json?: string; all: boolean}
): Promise<unknown> {
  const target = apiPath(path)
  if (options.json !== undefined) {
    try {
      JSON.parse(options.json)
    } catch (error) {
      throw new Error(`the body is no valid JSON: ${(error as Error).message}`)
    }
  }
  if (!options.all) return client.request(verb, target, options.json)
  if (verb !== 'GET') throw new Error('--all only follows the pages of a GET')
  const [route = '', query = ''] = target.split('?', 2)
  const endpoint = route.replace(/^\/api\//, '').replace(/\/$/, '')
  return client.all(
    endpoint,
    z.unknown(),
    Object.fromEntries(new URLSearchParams(query))
  )
}

/** Reads a request body from a file, or from stdin for `-`. */
export async function readBody(file: string): Promise<string> {
  if (file !== '-') return readFile(file, 'utf8')
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

const OpenApi = z.object({
  info: z.object({version: z.string()}).loose(),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  components: z.object({schemas: z.record(z.string(), z.unknown())}).loose(),
})
type OpenApi = z.output<typeof OpenApi>

/**
 * The server's OpenAPI schema, cached on disk. It matches the running
 * Paperless, so a request built from it fits that version.
 */
export async function loadSchema(
  client: PaperlessClient,
  cacheDir: string,
  refresh: boolean
): Promise<OpenApi> {
  const file = nodePath.join(cacheDir, 'schema.json')
  if (!refresh) {
    const cached = await readFile(file, 'utf8').catch(() => undefined)
    if (cached !== undefined) return OpenApi.parse(JSON.parse(cached))
  }
  const schema = OpenApi.parse(
    await client.request('GET', '/api/schema/?format=json')
  )
  await mkdir(cacheDir, {recursive: true})
  await writeFile(file, JSON.stringify(schema))
  return schema
}

/** Every path, with its methods, optionally only those containing `filter`. */
export function listPaths(schema: OpenApi, filter?: string): string[] {
  return Object.entries(schema.paths)
    .filter(([path]) => filter === undefined || path.includes(filter))
    .map(
      ([path, operations]) =>
        `${Object.keys(operations)
          .filter((key) => METHODS.has(key.toUpperCase()))
          .map((key) => key.toUpperCase())
          .join(',')} ${path}`
    )
}

/**
 * The operations of one path, with every `$ref` written out, so a request
 * can be built from it alone. `/api/documents/12/` finds
 * `/api/documents/{id}/`.
 */
export function describePath(
  schema: OpenApi,
  path: string,
  only?: Method
): Record<string, unknown> {
  const wanted = apiPath(path).split('?')[0] ?? ''
  const found =
    Object.keys(schema.paths).find((candidate) => candidate === wanted) ??
    Object.keys(schema.paths).find((candidate) =>
      new RegExp(
        `^${candidate.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+')}$`
      ).test(wanted)
    )
  if (found === undefined) {
    throw new Error(
      `the API has no path ${wanted}; paperless schema --list ${wanted.split('/')[2] ?? ''} lists the close ones`
    )
  }
  const operations = schema.paths[found] ?? {}
  const result: Record<string, unknown> = {path: found}
  for (const [key, operation] of Object.entries(operations)) {
    const verb = key.toUpperCase()
    if (!METHODS.has(verb) || (only !== undefined && verb !== only)) continue
    const {
      security: _security,
      tags: _tags,
      ...rest
    } = operation as Record<string, unknown>
    result[verb] = inline(schema, rest, new Set(), 0)
  }
  return result
}

function inline(
  schema: OpenApi,
  value: unknown,
  stack: Set<string>,
  depth: number
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => inline(schema, item, stack, depth))
  }
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const ref = record['$ref']
  if (typeof ref === 'string') {
    const name = ref.split('/').pop() ?? ref
    if (stack.has(name) || depth > 8) return {$ref: name}
    const next = new Set(stack).add(name)
    return inline(schema, schema.components.schemas[name], next, depth + 1)
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [
      key,
      inline(schema, item, stack, depth),
    ])
  )
}
