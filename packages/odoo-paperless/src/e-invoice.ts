import {execFile} from 'node:child_process'
import {copyFile, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {defined} from './defined.ts'
import type {Party, Ubl} from './ubl.ts'

/**
 * What `e-invoice.typ` lays out: the UBL model with every label in French and
 * every value already written as it is printed. The template decides nothing.
 */
export interface EInvoiceData {
  title: string
  /** Number, dates and references, in order. */
  fields: Field[]
  supplier: PartyBlock
  customer: PartyBlock
  lines: LineRow[]
  vat: VatRow[]
  totals: TotalRow[]
  payment: Field[]
  notes: string[]
  footer: string
  /** The name the original XML is attached under. */
  attachment: string
}

export interface Field {
  label: string
  value: string
}

export interface PartyBlock {
  heading: string
  name: string
  /** The legal name, when it is not the name. */
  legalName?: string
  address: string[]
  vat?: string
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

export interface TotalRow extends Field {
  /** The amount to pay, set apart from the others. */
  strong?: boolean
}

const SRC = nodePath.dirname(fileURLToPath(import.meta.url))
const TEMPLATE = nodePath.join(SRC, 'e-invoice.typ')
/** DejaVu Sans, which Typst does not have built in. */
const FONTS = nodePath.join(SRC, '..', 'fonts')

/** UN/ECE Recommendation 20 units, as a French invoice writes them. */
const UNITS: Record<string, string> = {
  C62: '',
  EA: '',
  H87: '',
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

/** Writes a UBL model the way the `E-invoice` PDF prints it, in French. */
export function eInvoiceData(ubl: Ubl, attachment: string): EInvoiceData {
  const credit = ubl.kind === 'credit-note'
  const of = credit ? 'de la note de crédit' : 'de facture'
  const money = (amount: string) => formatMoney(amount, ubl.currency)

  const fields: Field[] = [
    {
      label: credit ? 'Numéro de la note de crédit' : 'Numéro de facture',
      value: ubl.id,
    },
    {label: `Date ${of}`, value: formatDate(ubl.issueDate)},
  ]
  if (ubl.dueDate !== undefined) {
    fields.push({label: "Date d'échéance", value: formatDate(ubl.dueDate)})
  }
  if (ubl.invoiceReferences.length > 0) {
    fields.push({
      label:
        ubl.invoiceReferences.length > 1
          ? 'Factures créditées'
          : 'Facture créditée',
      value: ubl.invoiceReferences.join(', '),
    })
  }
  if (ubl.buyerReference !== undefined) {
    fields.push({label: 'Votre référence', value: ubl.buyerReference})
  }

  const t = ubl.totals
  const totals: TotalRow[] = [
    {label: 'Total HTVA des lignes', value: money(t.lines)},
  ]
  if (t.allowances !== undefined) {
    totals.push({label: 'Remises', value: money(`-${t.allowances}`)})
  }
  if (t.charges !== undefined) {
    totals.push({label: 'Frais', value: money(t.charges)})
  }
  if (t.allowances !== undefined || t.charges !== undefined) {
    totals.push({label: 'Total HTVA', value: money(t.taxExclusive)})
  }
  totals.push(
    {label: 'TVA', value: money(t.tax)},
    {label: 'Total TVAC', value: money(t.taxInclusive)}
  )
  if (t.prepaid !== undefined) {
    totals.push({label: 'Déjà payé', value: money(`-${t.prepaid}`)})
  }
  if (t.rounding !== undefined) {
    totals.push({label: 'Arrondi', value: money(t.rounding)})
  }
  totals.push({
    label: credit ? 'Montant à rembourser' : 'Montant à payer',
    value: money(t.payable),
    strong: true,
  })

  const payment: Field[] = []
  const p = ubl.payment
  if (p.iban !== undefined)
    payment.push({label: 'IBAN', value: formatIban(p.iban)})
  if (p.bic !== undefined) payment.push({label: 'BIC', value: p.bic})
  if (p.accountName !== undefined) {
    payment.push({label: 'Titulaire du compte', value: p.accountName})
  }
  if (p.paymentId !== undefined) {
    const ogm = formatOgm(p.paymentId)
    payment.push(
      ogm === undefined
        ? {label: 'Communication', value: p.paymentId}
        : {label: 'Communication structurée', value: ogm}
    )
  }
  if (p.terms !== undefined) {
    payment.push({label: 'Conditions de paiement', value: p.terms})
  }

  return defined({
    title: credit ? 'Note de crédit' : 'Facture',
    fields,
    supplier: partyBlock('Fournisseur', ubl.supplier),
    customer: partyBlock('Client', ubl.customer),
    lines: ubl.lines.map((line) =>
      defined({
        name: line.name,
        description: line.description,
        quantity: [
          formatDecimal(line.quantity),
          UNITS[line.unitCode ?? ''] ?? line.unitCode,
        ]
          .filter(Boolean)
          .join(' '),
        unitPrice: money(line.unitPrice),
        vat: formatRate(line.vatCategory, line.vatPercent),
        net: money(line.net),
      })
    ),
    vat: ubl.vat.map((subtotal) =>
      defined({
        rate: formatRate(subtotal.category, subtotal.percent),
        taxable: money(subtotal.taxable),
        tax: money(subtotal.tax),
        reason: subtotal.exemptionReason,
      })
    ),
    totals,
    payment,
    notes: ubl.notes,
    footer:
      `Document établi à partir de la facture électronique Peppol ${ubl.id}. ` +
      `Le fichier XML original, ${attachment}, est joint à ce PDF.`,
    attachment,
  })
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

function partyBlock(heading: string, party: Party): PartyBlock {
  const town = [party.postalCode, party.city].filter(Boolean).join(' ')
  const country =
    party.country === undefined
      ? undefined
      : (COUNTRIES[party.country] ?? party.country)
  return defined({
    heading,
    name: party.name,
    legalName: party.legalName === party.name ? undefined : party.legalName,
    address: [party.street, party.additionalStreet, town, country].filter(
      (line): line is string => line !== undefined && line !== ''
    ),
    vat: party.vat,
  })
}

/**
 * `1021.00` → `1021,00 €`. No thousands separator: OCR reads `1 021,00` as two
 * numbers.
 */
export function formatMoney(amount: string, currency: string): string {
  return `${formatDecimal(amount)} ${currency === 'EUR' ? '€' : currency}`
}

/** `1.5` → `1,5`. */
function formatDecimal(value: string): string {
  return value.replace('.', ',')
}

/** `2026-03-02` → `02/03/2026`. */
export function formatDate(date: string): string {
  const [year, month, day] = date.split('-')
  return `${day}/${month}/${year}`
}

/** `21` → `21 %`; another category than standard says which. */
export function formatRate(
  category: string,
  percent: string | undefined
): string {
  const rate = percent === undefined ? undefined : `${formatDecimal(percent)} %`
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
