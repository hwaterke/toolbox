import {z} from 'zod'
import type {Catalog} from './catalog.ts'
import type {HomeboxClient, Method} from './client.ts'

/**
 * The writes with nothing to lose. Every other one is refused: Homebox has no
 * trash and no history, and its updates erase what their body leaves out.
 */
const WRITES = [
  /^POST tags$/,
  /^(PUT|DELETE) tags\/[^/]+$/,
  /^POST (templates|entity-types)$/,
  /^PUT entities\/[^/]+\/attachments\/[^/]+$/,
  /^POST entities\/[^/]+\/maintenance$/,
  /^POST actions\/(ensure-asset-ids|set-primary-photos|create-missing-thumbnails)$/,
]

/** `tags/12` from `tags/12`, `/tags/12/` or `/api/v1/tags/12`, query kept. */
export function apiPath(path: string): string {
  const [route = '', query] = path.split(/\?(.*)/s, 2)
  const clean = decodeURIComponent(route)
    .replace(/\/{2,}/g, '/')
    .replace(/^\/|\/$/g, '')
    .replace(/^api\/v1\//, '')
  if (!/^[\w/-]+$/.test(clean)) throw new Error(`${path} is no API path`)
  return query === undefined ? clean : `${clean}?${query}`
}

/** Any read of the REST API, and the writes above. */
export async function call(
  client: HomeboxClient,
  catalog: () => Promise<Catalog>,
  verb: string,
  path: string,
  json?: string
): Promise<unknown> {
  const method = verb.toUpperCase()
  const target = apiPath(path)
  const line = `${method} ${target.split('?')[0]}`
  if (method !== 'GET' && !WRITES.some((write) => write.test(line))) {
    throw new Error(
      `${line} is refused, as it could lose data; use homebox apply or delete, or the web page`
    )
  }
  let body: unknown
  if (json !== undefined) {
    try {
      body = JSON.parse(json)
    } catch (error) {
      throw new Error(`the body is no valid JSON: ${(error as Error).message}`)
    }
  }
  const tag = /^(PUT|DELETE) tags\/(.+)$/.exec(line)?.[2]?.toLowerCase()
  if (tag !== undefined) {
    if (method === 'DELETE') await refuseUsedTag(client, await catalog(), tag)
    else body = {...(await currentTag(client, tag)), ...Object(body)}
  }
  return (
    (await client.request(method as Method, target, body)) ?? `${line}: done`
  )
}

const Tag = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  color: z.string(),
  icon: z.string(),
  parentId: z.string().nullable(),
})

/** The tag as it is, as an update erases what its body leaves out. */
async function currentTag(
  client: HomeboxClient,
  id: string
): Promise<z.output<typeof Tag>> {
  const tags = z.array(Tag).parse(await client.request('GET', 'tags'))
  const found = tags.find((tag) => tag.id === id)
  if (found === undefined) throw new Error(`there is no tag ${id}`)
  return found
}

/** A tag in use is taken off first, with apply, which can be undone. */
async function refuseUsedTag(
  client: HomeboxClient,
  catalog: Catalog,
  id: string
): Promise<void> {
  const {name} = await currentTag(client, id)
  const params = new URLSearchParams({tags: id, includeArchived: 'true'})
  for (const type of catalog.types) params.append('entityTypeIds', type.id)
  const {total} = z
    .object({total: z.number()})
    .parse(await client.request('GET', `entities?${params}`))
  const above = catalog.tags.get(id)?.path ?? []
  const holds = [...catalog.tags.values()].some(
    ({path}) =>
      path.length > above.length && above.every((part, i) => part === path[i])
  )
  if (total > 0 || holds) {
    throw new Error(
      `the tag ${name} is in use (things: ${total}${holds ? ', and other tags are under it' : ''}); take it off with homebox apply first`
    )
  }
}
