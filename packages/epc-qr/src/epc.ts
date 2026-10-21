import {formatAmount} from './validate.ts'

export type Transfer = {
  name: string
  iban: string
  bic?: string | undefined
  cents?: number | undefined
  /** The free text field. A Belgian structured message goes here too. */
  text?: string | undefined
}

/** EPC069-12 allows at most 331 bytes in the whole payload. */
const MAX_BYTES = 331

/**
 * The EPC069-12 payload, version 002, in UTF-8. One field per line; the
 * structured RF reference and the purpose code stay empty.
 */
export function epcPayload(transfer: Transfer): string {
  const lines = [
    'BCD',
    '002',
    '1',
    'SCT',
    transfer.bic ?? '',
    transfer.name,
    transfer.iban,
    transfer.cents === undefined ? '' : `EUR${formatAmount(transfer.cents)}`,
    '',
    '',
    transfer.text ?? '',
  ]
  // The standard forbids a line feed after the last filled field.
  while (lines.at(-1) === '') lines.pop()
  const payload = lines.join('\n')
  const bytes = Buffer.byteLength(payload)
  if (bytes > MAX_BYTES) {
    throw new Error(
      `the QR code holds ${MAX_BYTES} bytes and this one needs ${bytes}: shorten the name or the text`
    )
  }
  return payload
}
