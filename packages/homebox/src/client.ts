export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

export interface ClientOptions {
  url: string
  key: string
  /** How to replace a key Homebox refuses. */
  keyFix: string
  fetch?: typeof fetch
}

/** The transport of the Homebox REST API. Paths are relative to `/api/v1/`. */
export class HomeboxClient {
  readonly url: string
  readonly #key: string
  readonly #keyFix: string
  readonly #fetch: typeof fetch

  constructor(options: ClientOptions) {
    this.url = options.url
    this.#key = options.key
    this.#keyFix = options.keyFix
    this.#fetch = options.fetch ?? globalThis.fetch
  }

  /** Sends a request and returns its JSON answer, or undefined for an empty one. */
  async request(
    method: Method,
    path: string,
    body?: unknown
  ): Promise<unknown> {
    const text = await (await this.raw(method, path, body)).text()
    return text === '' ? undefined : (JSON.parse(text) as unknown)
  }

  /** Sends a request, a FormData as multipart and anything else as JSON. */
  async raw(method: Method, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#key}`,
    }
    const form = body instanceof FormData
    if (body !== undefined && !form) {
      headers['Content-Type'] = 'application/json'
    }
    const response = await this.#fetch(`${this.url}/api/v1/${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : {body: form ? body : JSON.stringify(body)}),
    }).catch((error: unknown) => {
      // Not its message: one about a bad header prints the key.
      const cause = (error as {cause?: {code?: string}}).cause
      throw new Error(
        `homebox cannot be reached at ${this.url} (${cause?.code ?? (error as Error).name}); check url in the config, and the network`
      )
    })
    const where = `${method} ${path.split('?')[0]}`
    if (response.status === 401) {
      throw new Error(`homebox refused the API key; ${this.#keyFix}`)
    }
    if (!response.ok) {
      const text = await response.text()
      throw new Error(
        `homebox: ${where} failed with ${response.status}: ${text.slice(0, 300)}`
      )
    }
    return response
  }
}
