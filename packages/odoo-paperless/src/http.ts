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
