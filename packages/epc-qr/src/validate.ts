/**
 * IBAN length per country, for every country in the SEPA scheme. EPC QR codes
 * carry SEPA credit transfers only, so any other country is an error.
 */
const IBAN_LENGTHS: Record<string, number> = {
  AD: 24,
  AL: 28,
  AT: 20,
  BE: 16,
  BG: 22,
  CH: 21,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  EE: 20,
  ES: 24,
  FI: 18,
  FR: 27,
  GB: 22,
  GI: 23,
  GR: 27,
  HR: 21,
  HU: 28,
  IE: 22,
  IS: 26,
  IT: 27,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  MC: 27,
  MD: 24,
  ME: 22,
  MK: 19,
  MT: 31,
  NL: 18,
  NO: 15,
  PL: 28,
  PT: 25,
  RO: 24,
  RS: 22,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  VA: 22,
}

/** The largest amount EPC allows, in cents. */
const MAX_CENTS = 99_999_999_999

/** Returns the IBAN in its compact form, or throws when it is not valid. */
export function parseIban(input: string): string {
  const iban = input.replace(/\s+/g, '').toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)) {
    throw new Error(`IBAN ${input}: not an IBAN`)
  }
  const country = iban.slice(0, 2)
  const length = IBAN_LENGTHS[country]
  if (length === undefined) {
    throw new Error(`IBAN ${input}: ${country} is not a SEPA country`)
  }
  if (iban.length !== length) {
    throw new Error(
      `IBAN ${input}: ${country} IBANs have ${length} characters, not ${iban.length}`
    )
  }
  // ISO 13616: move the country and check digits to the end, letters become
  // 10 to 35, and the number mod 97 is 1.
  const digits = (iban.slice(4) + iban.slice(0, 4))
    .split('')
    .map((char) => parseInt(char, 36).toString())
    .join('')
  if (mod97(digits) !== 1) {
    throw new Error(`IBAN ${input}: the checksum is wrong`)
  }
  return iban
}

/** The IBAN in groups of 4, as printed on paper. */
export function formatIban(iban: string): string {
  return iban.replace(/(.{4})(?=.)/g, '$1 ')
}

/** Returns the BIC in upper case, or throws when its format is wrong. */
export function parseBic(input: string): string {
  const bic = input.trim().toUpperCase()
  if (!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(bic)) {
    throw new Error(`BIC ${input}: not a BIC (8 or 11 characters)`)
  }
  return bic
}

/** Returns the amount in cents, from "42.50" or "42,50". */
export function parseAmount(input: string): number {
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(input.trim())
  if (match === null) {
    throw new Error(
      `amount ${input}: write it as 42.50 or 42,50, with at most 2 decimals`
    )
  }
  const cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
  if (cents < 1 || cents > MAX_CENTS) {
    throw new Error(`amount ${input}: must be from 0.01 to 999999999.99`)
  }
  return cents
}

/** The amount as EPC and the summary write it: 42.50. */
export function formatAmount(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
}

/**
 * Returns the Belgian structured message as +++123/4567/89002+++, or throws
 * when its checksum is wrong. The last 2 digits are the first 10 mod 97, and 97
 * when that is 0.
 */
export function parseOgm(input: string): string {
  const digits = input.replace(/[+*/\s]/g, '')
  if (!/^\d{12}$/.test(digits)) {
    throw new Error(`structured message ${input}: needs 12 digits`)
  }
  const check = Number(digits.slice(0, 10)) % 97 || 97
  if (check !== Number(digits.slice(10))) {
    throw new Error(`structured message ${input}: the checksum is wrong`)
  }
  return `+++${digits.slice(0, 3)}/${digits.slice(3, 7)}/${digits.slice(7)}+++`
}

/** Returns the text trimmed, or throws when it is empty, too long or multi-line. */
export function parseText(label: string, input: string, max: number): string {
  const text = input.trim()
  if (text === '') throw new Error(`${label}: is empty`)
  if (/[\r\n]/.test(text)) throw new Error(`${label}: must be one line`)
  // EPC limits characters, and a character is a code point, not a byte.
  const length = Array.from(text).length
  if (length > max) {
    throw new Error(`${label}: ${length} characters, the maximum is ${max}`)
  }
  return text
}

/** A string of digits mod 97, in chunks so the number never loses precision. */
function mod97(digits: string): number {
  let rest = 0
  for (let i = 0; i < digits.length; i += 7) {
    rest = Number(`${rest}${digits.slice(i, i + 7)}`) % 97
  }
  return rest
}
