import type {HomeboxClient, Method} from './client.ts'

const METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])

/** Calls with no way back, or that another command makes safer. */
const REFUSED: {call: RegExp; reason: string}[] = [
  {
    call: /^POST actions\/wipe-inventory$/,
    reason: 'it deletes the whole inventory',
  },
  {
    call: /^DELETE entities\//,
    reason: 'homebox delete saves the thing first',
  },
  {
    call: /^(PUT|PATCH) entities\/[^/]+$/,
    reason:
      'the body replaces the whole thing; homebox apply keeps the rest and can be undone',
  },
  {
    call: /^DELETE (users|groups)\b/,
    reason: 'it deletes an account or a group',
  },
  {
    call: /^POST users\/self\/api-keys$/,
    reason: 'the answer would print a new key; make it in Homebox',
  },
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

/** Any other call to the REST API. */
export async function call(
  client: HomeboxClient,
  verb: string,
  path: string,
  json?: string
): Promise<unknown> {
  const method = verb.toUpperCase()
  if (!METHODS.has(method)) {
    throw new Error(`${verb} is no HTTP method; use ${[...METHODS].join(', ')}`)
  }
  const target = apiPath(path)
  const line = `${method} ${target.split('?')[0]}`
  const refused = REFUSED.find((rule) =>
    rule.call.test(
      line.toLowerCase().replace(/^\w+/, (word) => word.toUpperCase())
    )
  )
  if (refused !== undefined) {
    throw new Error(`${line} is refused: ${refused.reason}`)
  }
  let body: unknown
  if (json !== undefined) {
    try {
      body = JSON.parse(json)
    } catch (error) {
      throw new Error(`the body is no valid JSON: ${(error as Error).message}`)
    }
  }
  return (
    (await client.request(method as Method, target, body)) ?? `${line}: done`
  )
}
