import {readFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {inflateSync} from 'node:zlib'
import {expect, test} from 'vitest'
import {
  eInvoiceData,
  formatDate,
  formatIban,
  formatMoney,
  formatOgm,
  formatRate,
  renderEInvoice,
} from '../src/e-invoice.ts'
import {parseUbl} from '../src/ubl.ts'

const DIR = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  'fixtures'
)
const FIXTURES = [
  'invoice-two-rates.xml',
  'credit-note.xml',
  'invoice-embedded-pdf.xml',
  'invoice-minimal.xml',
]
const fixture = (name: string) => readFile(nodePath.join(DIR, name))

/**
 * The files attached to a PDF, by name, as Typst writes them: a Filespec with
 * its relationship, pointing to an EmbeddedFile stream, Flate-compressed or
 * not. Enough for Typst's output; not a general PDF reader.
 */
function attachments(
  pdf: Buffer
): Map<string, {relationship?: string; bytes: Buffer}> {
  const raw = pdf.toString('latin1')
  const found = new Map<string, {relationship?: string; bytes: Buffer}>()
  for (const at of raw.matchAll(/\/Type\/Filespec/g)) {
    const spec = raw.slice(at.index, raw.indexOf('endobj', at.index))
    const name = /\/F\(([^)]*)\)/.exec(spec)?.[1] ?? ''
    const id = /\/EF<<\/F (\d+) 0 R/.exec(spec)?.[1]
    const relationship = /\/AFRelationship\/(\w+)/.exec(spec)?.[1]
    const object = new RegExp(
      `(?:^|\\n)${id} 0 obj\\n?<<([^]*?)>>\\n?stream\\r?\\n`
    ).exec(raw)
    if (object === null) throw new Error(`no object ${id} for ${name}`)
    const dictionary = object[1] ?? ''
    expect(dictionary).toContain('/Type/EmbeddedFile')
    const length = Number(/\/Length (\d+)/.exec(dictionary)?.[1])
    const start = object.index + object[0].length
    const stream = pdf.subarray(start, start + length)
    found.set(name, {
      relationship,
      bytes: dictionary.includes('/Filter/FlateDecode')
        ? inflateSync(stream)
        : stream,
    })
  }
  return found
}

test('amounts, dates, rates and IBANs are written the French way', () => {
  expect(formatMoney('1021.00', 'EUR')).toBe('1021,00 €')
  expect(formatMoney('-12.5', 'USD')).toBe('-12,5 USD')
  expect(formatDate('2026-03-02')).toBe('02/03/2026')
  expect(formatRate('S', '21')).toBe('21 %')
  expect(formatRate('S', '5.5')).toBe('5,5 %')
  expect(formatRate('E', '0')).toBe('exonéré')
  expect(formatRate('AE', undefined)).toBe('autoliquidation')
  expect(formatRate('XX', '3')).toBe('3 %, catégorie XX')
  expect(formatIban('BE68539007547034')).toBe('BE68 5390 0754 7034')
  expect(formatIban('BE68 5390 0754 7034')).toBe('BE68 5390 0754 7034')
})

test('a structured communication is written +++123/4567/89002+++', () => {
  for (const id of [
    '+++123/4567/89002+++',
    '***123/4567/89002***',
    '123456789002',
    '123 4567 89002',
  ]) {
    expect(formatOgm(id), id).toBe('+++123/4567/89002+++')
  }
  // 0 modulo 97 is written 97.
  expect(formatOgm('000000009797')).toBe('+++000/0000/09797+++')
  for (const id of ['123456789003', '12345678900', 'INV-2026-0003', '']) {
    expect(formatOgm(id), id).toBeUndefined()
  }
})

test('an invoice: its number and dates, its totals, how to pay it', async () => {
  const xml = await fixture('invoice-two-rates.xml')
  const data = eInvoiceData(parseUbl(xml.toString()), 'INV-2026-0001.xml')
  expect(data.title).toBe('Facture')
  expect(data.fields).toEqual([
    {label: 'Numéro de facture', value: 'INV-2026-0001'},
    {label: 'Date de facture', value: '02/03/2026'},
    {label: "Date d'échéance", value: '01/04/2026'},
    {label: 'Votre référence', value: 'PO-0042'},
  ])
  expect(data.supplier).toEqual({
    heading: 'Fournisseur',
    name: 'Exemple Fournisseur SRL',
    address: ["Rue de l'Exemple 1", '1000 Exempleville', 'Belgique'],
    vat: 'BE0000000097',
  })
  expect(data.lines.map((line) => [line.quantity, line.vat, line.net])).toEqual(
    [
      ['10 h', '21 %', '800,00 €'],
      ['2', '6 %', '50,00 €'],
    ]
  )
  expect(data.vat).toEqual([
    {rate: '21 %', taxable: '800,00 €', tax: '168,00 €'},
    {rate: '6 %', taxable: '50,00 €', tax: '3,00 €'},
  ])
  expect(data.totals).toEqual([
    {label: 'Total HTVA des lignes', value: '850,00 €'},
    {label: 'TVA', value: '171,00 €'},
    {label: 'Total TVAC', value: '1021,00 €'},
    {label: 'Montant à payer', value: '1021,00 €', strong: true},
  ])
  expect(data.payment).toEqual([
    {label: 'IBAN', value: 'BE68 5390 0754 7034'},
    {label: 'BIC', value: 'EXMPBEBB'},
    {label: 'Titulaire du compte', value: 'Exemple Fournisseur SRL'},
    {label: 'Communication structurée', value: '+++123/4567/89002+++'},
    {label: 'Conditions de paiement', value: '30 jours date de facture'},
  ])
  expect(data.footer).toBe(
    'Document établi à partir de la facture électronique Peppol INV-2026-0001. ' +
      'Le fichier XML original, INV-2026-0001.xml, est joint à ce PDF.'
  )
})

test('a credit note says so, and names the invoice it credits', async () => {
  const xml = await fixture('credit-note.xml')
  const data = eInvoiceData(parseUbl(xml.toString()), 'credit-note.xml')
  expect(data.title).toBe('Note de crédit')
  expect(data.fields).toEqual([
    {label: 'Numéro de la note de crédit', value: 'CN-2026-0001'},
    {label: 'Date de la note de crédit', value: '16/03/2026'},
    {label: 'Facture créditée', value: 'INV-2026-0001'},
    {label: 'Votre référence', value: 'PO-0042'},
  ])
  expect(data.totals.at(-1)).toEqual({
    label: 'Montant à rembourser',
    value: '90,75 €',
    strong: true,
  })
  expect(data.payment).toEqual([])
})

test('a payment id that is not an OGM is printed as it is', async () => {
  const xml = await fixture('invoice-embedded-pdf.xml')
  const data = eInvoiceData(parseUbl(xml.toString()), 'x.xml')
  expect(data.payment).toEqual([
    {label: 'IBAN', value: 'BE71 0961 2345 6769'},
    {label: 'Communication', value: 'INV-2026-0003'},
  ])
})

test.each(FIXTURES)(
  '%s renders as PDF/A-3b with the XML attached byte for byte',
  async (name) => {
    const xml = await fixture(name)
    const pdf = await renderEInvoice(parseUbl(xml.toString()), xml, name)
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    const raw = pdf.toString('latin1')
    expect(raw).toContain('<pdfaid:part>3</pdfaid:part>')
    expect(raw).toContain('<pdfaid:conformance>B</pdfaid:conformance>')
    const attached = attachments(pdf)
    expect([...attached.keys()]).toEqual([name])
    expect(attached.get(name)?.relationship).toBe('Source')
    expect(attached.get(name)?.bytes.equals(xml)).toBe(true)
  }
)
