import {execFile} from 'node:child_process'
import {copyFile, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {normalizeVat} from './config.ts'
import {defined} from './defined.ts'
import type {Party, Ubl} from './ubl.ts'

/**
 * What `e-invoice.typ` lays out: the UBL model with every label in French and
 * every value already written as it is printed. The template decides nothing.
 *
 * The layout is made for text extraction first: Paperless keeps poppler's
 * `pdftotext -layout`, so every fact is one `Label : value` line whose label
 * says whose it is, and nothing sits beside anything else outside a table row.
 */
export interface EInvoiceData {
  title: string
  /** The PDF's document information. */
  meta: Meta
  /** Number, dates, references and currency, in order. */
  fields: Field[]
  /** The supplier's fields, then the customer's. */
  parties: Field[][]
  lines: LineRow[]
  vat: VatRow[]
  /** One line each, right-aligned, in order. */
  totals: Field[]
  payment: Field[]
  notes: string[]
  /** On every page, beside the page number. */
  footer: string
  /** Where the PDF comes from, once, at the end. */
  provenance: string
  /** The name the original XML is attached under. */
  attachment: string
}

export interface Meta {
  title: string
  author: string
  description: string
  keywords: string[]
}

export interface Field {
  label: string
  /** One line, or several, such as an address. */
  value: string | string[]
  /** Set apart: a party's name, the amount to pay. */
  strong?: boolean
  /** Written in the text font, not in mono: names, addresses, terms. */
  prose?: boolean
}

export interface LineRow {
  name: string
  description?: string
  quantity: string
  unitPrice: string
  vat: string
  net: string
}

export interface VatRow {
  rate: string
  taxable: string
  tax: string
  reason?: string
}

const SRC = nodePath.dirname(fileURLToPath(import.meta.url))
const TEMPLATE = nodePath.join(SRC, 'e-invoice.typ')
/** DejaVu Sans, which Typst does not have built in. */
const FONTS = nodePath.join(SRC, '..', 'fonts')

/**
 * UN/ECE Recommendation 20 units, as a French invoice writes them. Any other
 * code, such as `1I` (fixed rate), is not printed.
 */
const UNITS: Record<string, string> = {
  HUR: 'h',
  DAY: 'jour(s)',
  WEE: 'semaine(s)',
  MON: 'mois',
  ANN: 'an(s)',
  KGM: 'kg',
  MTR: 'm',
  LTR: 'l',
  KWH: 'kWh',
}

/** UNCL5305 VAT categories other than the standard rate. */
const VAT_CATEGORIES: Record<string, string> = {
  Z: 'taux zéro',
  E: 'exonéré',
  AE: 'autoliquidation',
  K: 'livraison intracommunautaire',
  G: 'exportation',
  O: 'hors champ TVA',
  L: 'IGIC',
  M: 'IPSI',
}

const COUNTRIES: Record<string, string> = {
  BE: 'Belgique',
  DE: 'Allemagne',
  FR: 'France',
  LU: 'Luxembourg',
  NL: 'Pays-Bas',
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  quot: '"',
  lt: '<',
  gt: '>',
  euro: '€',
  nbsp: '\u00a0',
}

/** A reference that says there is none. */
const NO_REFERENCE = /^(n\/?a|none|-|\/)$/i

/** Writes a UBL model the way the `E-invoice` PDF prints it, in French. */
export function eInvoiceData(ubl: Ubl, attachment: string): EInvoiceData {
  const credit = ubl.kind === 'credit-note'
  const title = credit ? 'Note de crédit' : 'Facture'
  const of = credit ? 'de la note de crédit' : 'de facture'
  const id = decodeEntities(ubl.id)
  const money = (amount: string) => formatMoney(amount, ubl.currency)

  const fields: Field[] = [
    {
      label: credit ? 'Numéro de la note de crédit' : 'Numéro de facture',
      value: id,
    },
    {label: `Date ${of}`, value: ubl.issueDate},
  ]
  if (ubl.dueDate !== undefined) {
    fields.push({label: "Date d'échéance", value: ubl.dueDate})
  }
  if (ubl.invoiceReferences.length > 0) {
    fields.push({
      label:
        ubl.invoiceReferences.length > 1
          ? 'Factures créditées'
          : 'Facture créditée',
      value: ubl.invoiceReferences.map(decodeEntities).join(', '),
    })
  }
  const reference = text(ubl.buyerReference)
  if (reference !== undefined && !NO_REFERENCE.test(reference)) {
    fields.push({label: 'Votre référence', value: reference, prose: true})
  }
  fields.push({label: 'Devise', value: ubl.currency})

  const t = ubl.totals
  const allowances = nonZero(t.allowances)
  const charges = nonZero(t.charges)
  const prepaid = nonZero(t.prepaid)
  const rounding = nonZero(t.rounding)
  const totals: Field[] = []
  if (allowances !== undefined || charges !== undefined) {
    totals.push({label: 'Total HTVA des lignes', value: money(t.lines)})
  }
  if (allowances !== undefined) {
    totals.push({label: 'Remises', value: money(negate(allowances))})
  }
  if (charges !== undefined) {
    totals.push({label: 'Frais', value: money(charges)})
  }
  totals.push(
    {label: 'Total HTVA', value: money(t.taxExclusive)},
    {label: 'Total TVA', value: money(t.tax)},
    {label: 'Total TVAC', value: money(t.taxInclusive)}
  )
  if (prepaid !== undefined) {
    totals.push({label: 'Déjà payé', value: money(negate(prepaid))})
  }
  if (rounding !== undefined) {
    totals.push({label: 'Arrondi', value: money(rounding)})
  }
  totals.push({
    label: credit ? 'Montant à rembourser' : 'Montant à payer',
    value: money(t.payable),
    strong: true,
  })

  const payment: Field[] = []
  const p = ubl.payment
  if (p.iban !== undefined) {
    payment.push({label: 'IBAN', value: formatIban(p.iban)})
  }
  if (p.bic !== undefined) payment.push({label: 'BIC', value: p.bic})
  const holder = text(p.accountName)
  if (holder !== undefined) {
    payment.push({label: 'Titulaire du compte', value: holder, prose: true})
  }
  const paymentId = text(p.paymentId)
  const ogm = paymentId === undefined ? undefined : formatOgm(paymentId)
  if (paymentId !== undefined) {
    payment.push(
      ogm === undefined
        ? {label: 'Communication', value: paymentId}
        : {label: 'Communication structurée', value: ogm}
    )
  }
  const terms = paymentTerms(p.terms, paymentId)
  if (terms !== undefined) {
    payment.push({label: 'Conditions de paiement', value: terms, prose: true})
  }

  const supplier = decodeEntities(ubl.supplier.name)
  const customer = decodeEntities(ubl.customer.name)
  const supplierVat =
    ubl.supplier.vat === undefined ? undefined : normalizeVat(ubl.supplier.vat)
  return {
    title,
    meta: {
      title: `${title} ${id}`,
      author: supplier,
      description:
        `${title} ${id} de ${supplier} à ${customer}, du ${ubl.issueDate}, ` +
        `${credit ? 'à rembourser' : 'à payer'} ` +
        `${formatDecimal(twoDecimals(t.payable))} ${ubl.currency}`,
      keywords: [title, id, supplierVat, ogm, 'Peppol', 'UBL'].filter(
        (keyword): keyword is string => keyword !== undefined
      ),
    },
    fields,
    parties: [
      partyFields('Fournisseur', 'du fournisseur', ubl.supplier),
      partyFields('Client', 'du client', ubl.customer),
    ],
    lines: ubl.lines.map((line) => {
      const name = decodeEntities(line.name)
      const description = text(line.description)
      return defined({
        name,
        description: description === name ? undefined : description,
        quantity: [
          trimZeros(formatDecimal(line.quantity)),
          UNITS[line.unitCode ?? ''],
        ]
          .filter(Boolean)
          .join(' '),
        unitPrice: money(line.unitPrice),
        vat: formatRate(line.vatCategory, line.vatPercent),
        net: money(line.net),
      })
    }),
    vat: ubl.vat.map((subtotal) =>
      defined({
        rate: formatRate(subtotal.category, subtotal.percent),
        taxable: money(subtotal.taxable),
        tax: money(subtotal.tax),
        reason: text(subtotal.exemptionReason),
      })
    ),
    totals,
    payment,
    notes: ubl.notes.map(decodeEntities).filter((note) => note !== ''),
    footer: `${title} ${id}`,
    provenance:
      `Document établi à partir de la facture électronique Peppol ${id}. ` +
      `Le fichier XML original, ${attachment}, est joint à ce PDF.`,
    attachment,
  }
}

/**
 * Renders the `E-invoice` PDF: PDF/A-3b, with `xml` attached byte for byte as
 * `attachment`. Only Typst's built-in fonts and the package's own are used, so
 * the output does not depend on the fonts of the machine.
 */
export async function renderEInvoice(
  ubl: Ubl,
  xml: Uint8Array,
  attachment: string
): Promise<Buffer> {
  // Typst reads files only under its root: everything goes in one directory.
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'odoo-paperless-'))
  try {
    await copyFile(TEMPLATE, nodePath.join(dir, 'e-invoice.typ'))
    await writeFile(
      nodePath.join(dir, 'data.json'),
      JSON.stringify(eInvoiceData(ubl, attachment))
    )
    await writeFile(nodePath.join(dir, 'original.xml'), xml)
    await promisify(execFile)('typst', [
      'compile',
      '--root',
      dir,
      '--ignore-system-fonts',
      '--font-path',
      FONTS,
      '--pdf-standard',
      'a-3b',
      '--input',
      'data=/data.json',
      '--input',
      'xml=/original.xml',
      nodePath.join(dir, 'e-invoice.typ'),
      nodePath.join(dir, 'out.pdf'),
    ]).catch((error: NodeJS.ErrnoException & {stderr?: string}) => {
      if (error.code === 'ENOENT') {
        throw new Error(
          'typst is not on PATH; install Typst 0.15 (brew install typst) and run again'
        )
      }
      throw new Error(
        `typst could not render the PDF: ${error.stderr?.trim() || error.message}`
      )
    })
    return await readFile(nodePath.join(dir, 'out.pdf'))
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
}

/** A party's name, legal name, address and VAT number, each labelled whose. */
function partyFields(heading: string, whose: string, party: Party): Field[] {
  const name = decodeEntities(party.name)
  const fields: Field[] = [{label: heading, value: name, strong: true}]
  const legalName = text(party.legalName)
  if (legalName !== undefined && legalName !== name) {
    fields.push({
      label: `Dénomination légale ${whose}`,
      value: legalName,
      prose: true,
    })
  }
  const town = [party.postalCode, party.city].filter(Boolean).join(' ')
  const country =
    party.country === undefined
      ? undefined
      : (COUNTRIES[party.country] ?? party.country)
  const address = [party.street, party.additionalStreet, town, country]
    .map(text)
    .filter((line): line is string => line !== undefined)
  if (address.length > 0) {
    fields.push({label: `Adresse ${whose}`, value: address, prose: true})
  }
  if (party.vat !== undefined) {
    fields.push({label: `N° TVA ${whose}`, value: normalizeVat(party.vat)})
  }
  return fields
}

/**
 * The payment terms, without a `Conditions de paiement :` the sender already
 * wrote, or undefined when they only repeat the payment id.
 */
function paymentTerms(
  terms: string | undefined,
  paymentId: string | undefined
): string | undefined {
  const cleaned = text(terms)
    ?.replace(/^conditions de paiement\s*:\s*/i, '')
    .trim()
  if (cleaned === undefined || cleaned === '') return undefined
  const digits = (value: string) => value.replace(/\D/g, '')
  if (
    paymentId !== undefined &&
    /^[\d\s+*/]+$/.test(cleaned) &&
    digits(cleaned) === digits(paymentId)
  ) {
    return undefined
  }
  return cleaned
}

/**
 * HTML entities decoded: senders double-escape them, so the XML parser leaves
 * `&apos;` in the text. An unknown entity stays as it is.
 */
export function decodeEntities(value: string): string {
  return value
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      if (!name.startsWith('#')) return ENTITIES[name.toLowerCase()] ?? entity
      const code =
        name[1] === 'x' || name[1] === 'X'
          ? Number.parseInt(name.slice(2), 16)
          : Number(name.slice(1))
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity
    })
    .trim()
}

/** Decoded text, or undefined when there is none. */
function text(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const decoded = decodeEntities(value)
  return decoded === '' ? undefined : decoded
}

/** The amount, or undefined when there is none or it is zero. */
const nonZero = (amount: string | undefined) =>
  amount === undefined || Number(amount) === 0 ? undefined : amount

const negate = (amount: string) =>
  amount.startsWith('-') ? amount.slice(1) : `-${amount}`

/**
 * `1021` → `1021,00 €`: exactly 2 decimals, and no thousands separator, as
 * OCR reads `1 021,00` as two numbers.
 */
export function formatMoney(amount: string, currency: string): string {
  return `${formatDecimal(twoDecimals(amount))} ${currency === 'EUR' ? '€' : currency}`
}

/** `12.5` → `12.50`, `0.125` → `0.13`: rounded half away from zero. */
function twoDecimals(amount: string): string {
  const match = /^([-+]?)(\d*)(?:\.(\d*))?$/.exec(amount.trim())
  if (match === null) throw new Error(`${amount} is not an amount`)
  const [, sign, units = '', fraction = ''] = match
  let cents = BigInt(`${units || '0'}${fraction.padEnd(2, '0').slice(0, 2)}`)
  if (Number(fraction[2] ?? '0') >= 5) cents += 1n
  const digits = cents.toString().padStart(3, '0')
  const value = `${digits.slice(0, -2)}.${digits.slice(-2)}`
  return sign === '-' && cents !== 0n ? `-${value}` : value
}

/** `1.5` → `1,5`. */
function formatDecimal(value: string): string {
  return value.replace('.', ',')
}

/** `1,500` → `1,5`, `21,00` → `21`. */
function trimZeros(value: string): string {
  return value.includes(',') ? value.replace(/,?0+$/, '') : value
}

/** `21` → `21 %`; another category than standard says which. */
export function formatRate(
  category: string,
  percent: string | undefined
): string {
  const rate =
    percent === undefined ? undefined : `${trimZeros(formatDecimal(percent))} %`
  if (category === 'S') return rate ?? 'taux normal'
  const name = VAT_CATEGORIES[category] ?? `catégorie ${category}`
  return rate === undefined || Number(percent) === 0 ? name : `${rate}, ${name}`
}

/** `BE68539007547034` → `BE68 5390 0754 7034`. */
export function formatIban(iban: string): string {
  return iban.replace(/\s+/g, '').replace(/(.{4})(?=.)/g, '$1 ')
}

/**
 * A Belgian structured communication, written `+++123/4567/89002+++`, or
 * undefined when the payment id is not one: twelve digits whose last two are
 * the first ten modulo 97, or 97 when that is 0.
 */
export function formatOgm(paymentId: string): string | undefined {
  const digits = paymentId.replace(/[\s+*/]/g, '')
  if (!/^\d{12}$/.test(digits)) return undefined
  const check = Number(digits.slice(0, 10)) % 97 || 97
  if (check !== Number(digits.slice(10))) return undefined
  return `+++${digits.slice(0, 3)}/${digits.slice(3, 7)}/${digits.slice(7)}+++`
}
