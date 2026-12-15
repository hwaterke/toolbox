import {expect, test} from 'vitest'
import {z} from 'zod'
import {PaperlessClient} from '../src/index.ts'

// Synthetic host and token.
const HOST = 'http://paperless.example.org:8000'

function client(
  answer: (url: URL, init: RequestInit) => Response,
  extra: Partial<ConstructorParameters<typeof PaperlessClient>[0]> = {}
) {
  const fetch = async (url: string, init: RequestInit) =>
    answer(new URL(url), init)
  return new PaperlessClient({
    url: `${HOST}///`,
    token: 't',
    fetch: fetch as unknown as typeof globalThis.fetch,
    sleep: async () => {},
    pollInterval: 1000,
    pollTimeout: 2000,
    ...extra,
  })
}

test('sends the token and API version, and JSON bodies as JSON', async () => {
  let seen: RequestInit | undefined
  const answer = await client((url, init) => {
    seen = init
    expect(url.href).toBe(`${HOST}/api/tags/1/`)
    return Response.json({id: 1})
  }).request('PATCH', '/api/tags/1/', '{"name":"x"}')
  expect(answer).toEqual({id: 1})
  expect(seen?.headers).toEqual({
    Authorization: 'Token t',
    Accept: 'application/json; version=10',
    'Content-Type': 'application/json',
  })
})

test('an empty answer is undefined', async () => {
  const answer = await client(() => new Response(null, {status: 204})).request(
    'DELETE',
    '/api/tags/1/'
  )
  expect(answer).toBeUndefined()
})

test('names the credential and its fix when the token is refused', async () => {
  const refused = client(() => new Response('', {status: 401}), {
    credential: 'the Keychain token',
    credentialFix: 'store a new one',
  })
  await expect(refused.request('GET', '/api/tags/')).rejects.toThrow(
    'paperless refused the Keychain token; store a new one'
  )
})

test('follows every page of a list', async () => {
  const items = await client((url) =>
    Response.json(
      url.searchParams.get('page') === '1'
        ? {next: 'more', results: [{id: 1}]}
        : {next: null, results: [{id: 2}]}
    )
  ).all('tags', z.object({id: z.number()}))
  expect(items).toEqual([{id: 1}, {id: 2}])
})

test('waits for an upload task and returns the document id', async () => {
  let polls = 0
  const id = await client(() => {
    polls++
    return Response.json(
      polls < 2
        ? [{status: 'started'}]
        : [{status: 'success', result_data: {document_id: 42}}]
    )
  }).waitForTask('task', 'a.pdf')
  expect(id).toBe(42)
})

test('gives up on a task after the timeout', async () => {
  await expect(
    client(() => Response.json([{status: 'pending'}])).waitForTask(
      'task',
      'a.pdf'
    )
  ).rejects.toThrow('paperless has not consumed a.pdf after 2 s')
})

test('a server that does not answer is named with its config key', async () => {
  const down = client(
    () => {
      throw Object.assign(new Error('fetch failed'), {
        cause: {code: 'ECONNREFUSED'},
      })
    },
    {urlKey: 'url in config.yaml'}
  )
  await expect(down.request('GET', '/api/tags/')).rejects.toThrow(
    `paperless cannot be reached at ${HOST} (ECONNREFUSED); check url in config.yaml in the config, and the network`
  )
})

test('a failed or revoked task says why, from result_data', async () => {
  await expect(
    client(() =>
      Response.json([{status: 'failure', result_data: {error: 'not a PDF'}}])
    ).waitForTask('task', 'a.pdf')
  ).rejects.toThrow('paperless could not consume a.pdf: {"error":"not a PDF"}')
  await expect(
    client(() => Response.json([{status: 'revoked'}])).waitForTask(
      'task',
      'a.pdf'
    )
  ).rejects.toThrow('paperless could not consume a.pdf: no message')
})
