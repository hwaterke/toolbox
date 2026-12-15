import {z} from 'zod'

/** The API version this client speaks; paperless-ngx 3.3 answers it. */
export const API_VERSION = 10

export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

/** A list endpoint's answer: one page of items. */
export const Page = <T extends z.ZodType>(item: T) =>
  z.object({
    count: z.number().int().optional(),
    next: z.string().nullable(),
    results: z.array(item),
  })

const Task = z.object({
  status: z.string(),
  result: z.string().nullish(),
  result_data: z
    .looseObject({document_id: z.number().int().nullish()})
    .nullish(),
})
const Tasks = z.union([
  z.array(Task),
  Page(Task).transform((page) => page.results),
])

/** A server that does not answer, said with its URL and the key to check. */
export function unreachable(
  name: string,
  url: string,
  key: string,
  error: unknown
): Error {
  const cause = (error as {cause?: {code?: string; message?: string}}).cause
  const reason = cause?.code ?? cause?.message ?? (error as Error).message
  return new Error(
    `${name} cannot be reached at ${url} (${reason}); check ${key} in the config, and the network`
  )
}

export interface ClientOptions {
  url: string
  token: string
  /** Where the token comes from, as error messages name it. */
  credential?: string
  /** How to replace a token Paperless refuses. */
  credentialFix?: string
  /** The config key that holds the URL, as error messages name it. */
  urlKey?: string
  fetch?: typeof fetch
  /** Waits between two polls of an upload task. */
  sleep?: (ms: number) => Promise<void>
  pollInterval?: number
  pollTimeout?: number
}

/**
 * The transport of the Paperless-ngx REST API: authenticated requests with
 * clear errors, every page of a list, raw downloads, and the wait for an
 * upload task. It knows no document semantics; callers build on it.
 */
export class PaperlessClient {
  readonly url: string
  readonly #token: string
  readonly #credential: string
  readonly #credentialFix: string
  readonly #urlKey: string
  readonly #fetch: typeof fetch
  readonly #sleep: (ms: number) => Promise<void>
  readonly #pollInterval: number
  readonly #pollTimeout: number

  constructor(options: ClientOptions) {
    this.url = options.url.replace(/\/+$/, '')
    this.#token = options.token
    this.#credential = options.credential ?? 'PAPERLESS_TOKEN'
    this.#credentialFix =
      options.credentialFix ??
      'make a new token in Paperless, under My Profile > API Auth Token'
    this.#urlKey = options.urlKey ?? 'paperless.url'
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.#pollInterval = options.pollInterval ?? 1000
    this.#pollTimeout = options.pollTimeout ?? 5 * 60 * 1000
  }

  /**
   * Sends a request and returns its JSON answer, or undefined for an empty
   * one. A string body is sent as JSON, a FormData as multipart.
   */
  async request(
    method: Method,
    path: string,
    body?: string | FormData
  ): Promise<unknown> {
    const response = await this.raw(method, path, body)
    const text = await response.text()
    return text === '' ? undefined : (JSON.parse(text) as unknown)
  }

  /**
   * Sends a request and returns the response once it is known to be a
   * success, for answers that are no JSON, such as a file.
   */
  async raw(
    method: Method,
    path: string,
    body?: string | FormData
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Token ${this.#token}`,
      Accept: `application/json; version=${API_VERSION}`,
    }
    if (typeof body === 'string') headers['Content-Type'] = 'application/json'
    const response = await this.#fetch(`${this.url}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : {body}),
    }).catch((error: unknown) => {
      throw unreachable('paperless', this.url, this.#urlKey, error)
    })
    const where = `${method} ${path.split('?')[0]}`
    if (response.status === 401) {
      throw new Error(
        `paperless refused ${this.#credential}; ${this.#credentialFix}`
      )
    }
    if (response.status === 403) {
      throw new Error(
        `paperless does not let the user of ${this.#credential} ${where}; give that user the permission in Paperless`
      )
    }
    if (!response.ok) {
      const text = await response.text()
      throw new Error(
        `paperless: ${where} failed with ${response.status}: ${text.slice(0, 300)}`
      )
    }
    return response
  }

  /** Every item of a list endpoint, page after page. */
  async all<T extends z.ZodType>(
    endpoint: string,
    item: T,
    query: Record<string, string> = {}
  ): Promise<z.output<T>[]> {
    const items: z.output<T>[] = []
    for (let page = 1; ; page++) {
      const params = new URLSearchParams({
        ...query,
        page: String(page),
        page_size: '100',
      })
      const answer = Page(item).parse(
        await this.request('GET', `/api/${endpoint}/?${params}`)
      )
      items.push(...answer.results)
      if (answer.next === null) return items
    }
  }

  /**
   * Waits for the consume task of an upload and returns the id of the new
   * document. `name` is the file, as error messages name it.
   */
  async waitForTask(task: string, name: string): Promise<number> {
    const path = `/api/tasks/?${new URLSearchParams({task_id: task})}`
    for (let waited = 0; ; waited += this.#pollInterval) {
      const [found] = Tasks.parse(await this.request('GET', path))
      // The exact values 3.3 answers, in lower case. A task not listed yet
      // is waited for like a pending one.
      switch (found?.status) {
        case 'success': {
          const id = found.result_data?.document_id
          if (id == null) {
            throw new Error(
              `paperless consumed ${name} but gave no document id: ${found.result ?? 'no message'}`
            )
          }
          return id
        }
        case 'failure':
        case 'revoked': {
          // 3.3 puts the reason in result_data; older versions in result.
          const data = found.result_data
          const reason =
            found.result ??
            (data == null || Object.keys(data).length === 0
              ? 'no message'
              : JSON.stringify(data))
          throw new Error(`paperless could not consume ${name}: ${reason}`)
        }
        case undefined:
        case 'pending':
        case 'started':
          break
        default:
          throw new Error(
            `paperless task ${task} for ${name} has status ${JSON.stringify(found?.status)}, which this client does not know; look at it in Paperless`
          )
      }
      if (waited >= this.#pollTimeout) {
        throw new Error(
          `paperless has not consumed ${name} after ${Math.round(this.#pollTimeout / 1000)} s; look at task ${task} in Paperless`
        )
      }
      await this.#sleep(this.#pollInterval)
    }
  }
}
