import {execFile} from 'node:child_process'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {expect, test} from 'vitest'
import {
  decodeEntities,
  eInvoiceData,
  formatIban,
  formatMoney,
  formatOgm,
  formatRate,
  renderEInvoice,
} from '../src/e-invoice.ts'
import {parseUbl} from '../src/ubl.ts'
import {attachments} from './utils/pdf.ts'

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
 * The lines of `pdftotext -layout`, with runs of spaces made one and lines
 * trimmed, as Paperless stores a PDF's text.
 */
async function pdfText(pdf: Buffer): Promise<string[]> {
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'e-invoice-test-'))
  try {
    const file = nodePath.join(dir, 'e-invoice.pdf')
    await writeFile(file, pdf)
    const {stdout} = await promisify(execFile)('pdftotext', [
      '-q',
      '-layout',
      '-enc',
      'UTF-8',
      file,
      '-',
    ])
    return stdout.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim())
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
}

test('amounts, rates and IBANs are written the French way', () => {
  expect(formatMoney('1021', 'EUR')).toBe('1021,00 €')
  expect(formatMoney('1021.00', 'EUR')).toBe('1021,00 €')
  expect(formatMoney('-12.5', 'USD')).toBe('-12,50 USD')
  expect(formatMoney('0.125', 'EUR')).toBe('0,13 €')
  expect(formatMoney('2.3449', 'EUR')).toBe('2,34 €')
  expect(formatMoney('-0.995', 'EUR')).toBe('-1,00 €')
  expect(formatMoney('-0.001', 'EUR')).toBe('0,00 €')
  expect(formatRate('S', '21')).toBe('21 %')
  expect(formatRate('S', '21.00')).toBe('21 %')
  expect(formatRate('S', '5.50')).toBe('5,5 %')
  expect(formatRate('E', '0')).toBe('exonéré')
  expect(formatRate('AE', undefined)).toBe('autoliquidation')
  expect(formatRate('XX', '3')).toBe('3 %, catégorie XX')
  expect(formatIban('BE68539007547034')).toBe('BE68 5390 0754 7034')
  expect(formatIban('BE68 5390 0754 7034')).toBe('BE68 5390 0754 7034')
})

test('HTML entities that senders double-escape are decoded', () => {
  expect(decodeEntities('l&apos;année &amp; &quot;x&quot; &lt;y&gt;')).toBe(
    'l\'année & "x" <y>'
  )
  expect(decodeEntities('10 &euro; &#233;t&#xE9;')).toBe('10 € été')
  expect(decodeEntities('&unknown; &#x110000;')).toBe('&unknown; &#x110000;')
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

test('an invoice: its number and dates, its parties, its totals, how to pay it', async () => {
  const xml = await fixture('invoice-two-rates.xml')
  const data = eInvoiceData(parseUbl(xml.toString()), 'INV-2026-0001.xml')
  expect(data.title).toBe('Facture')
  expect(data.fields).toEqual([
    {label: 'Numéro de facture', value: 'INV-2026-0001'},
    {label: 'Date de facture', value: '2026-03-02'},
    {label: "Date d'échéance", value: '2026-04-01'},
    {label: 'Votre référence', value: 'PO-0042', prose: true},
    {label: 'Devise', value: 'EUR'},
  ])
  expect(data.parties).toEqual([
    [
      {label: 'Fournisseur', value: 'Exemple Fournisseur SRL', strong: true},
      {
        label: 'Adresse du fournisseur',
        value: ["Rue de l'Exemple 1", '1000 Exempleville', 'Belgique'],
        prose: true,
      },
      {label: 'N° TVA du fournisseur', value: 'BE0000000097'},
    ],
    [
      {label: 'Client', value: 'Client Fictif SA', strong: true},
      {
        label: 'Adresse du client',
        value: ['Avenue du Test 22', 'Boîte 3', '4000 Testbourg', 'Belgique'],
        prose: true,
      },
      {label: 'N° TVA du client', value: 'BE0000000196'},
    ],
  ])
  expect(
    data.lines.map((line) => [
      line.quantity,
      line.unitPrice,
      line.vat,
      line.net,
    ])
  ).toEqual([
    ['10 h', '80,00 €', '21 %', '800,00 €'],
    ['2', '25,00 €', '6 %', '50,00 €'],
  ])
  expect(data.vat).toEqual([
    {rate: '21 %', taxable: '800,00 €', tax: '168,00 €'},
    {rate: '6 %', taxable: '50,00 €', tax: '3,00 €'},
  ])
  expect(data.totals).toEqual([
    {label: 'Total HTVA', value: '850,00 €'},
    {label: 'Total TVA', value: '171,00 €'},
    {label: 'Total TVAC', value: '1021,00 €'},
    {label: 'Montant à payer', value: '1021,00 €', strong: true},
  ])
  expect(data.payment).toEqual([
    {label: 'IBAN', value: 'BE68 5390 0754 7034'},
    {label: 'BIC', value: 'EXMPBEBB'},
    {
      label: 'Titulaire du compte',
      value: 'Exemple Fournisseur SRL',
      prose: true,
    },
    {label: 'Communication structurée', value: '+++123/4567/89002+++'},
    {
      label: 'Conditions de paiement',
      value: '30 jours date de facture',
      prose: true,
    },
  ])
  expect(data.notes).toEqual(['Merci pour votre confiance.'])
  expect(data.footer).toBe('Facture INV-2026-0001')
  expect(data.provenance).toBe(
    'Document établi à partir de la facture électronique Peppol INV-2026-0001. ' +
      'Le fichier XML original, INV-2026-0001.xml, est joint à ce PDF.'
  )
  expect(data.meta).toEqual({
    title: 'Facture INV-2026-0001',
    author: 'Exemple Fournisseur SRL',
    description:
      'Facture INV-2026-0001 de Exemple Fournisseur SRL à Client Fictif SA, ' +
      'du 2026-03-02, à payer 1021,00 EUR',
    keywords: [
      'Facture',
      'INV-2026-0001',
      'BE0000000097',
      '+++123/4567/89002+++',
      'Peppol',
      'UBL',
    ],
  })
})

test('a credit note says so, and names the invoice it credits', async () => {
  const xml = await fixture('credit-note.xml')
  const data = eInvoiceData(parseUbl(xml.toString()), 'credit-note.xml')
  expect(data.title).toBe('Note de crédit')
  expect(data.fields).toEqual([
    {label: 'Numéro de la note de crédit', value: 'CN-2026-0001'},
    {label: 'Date de la note de crédit', value: '2026-03-16'},
    {label: 'Facture créditée', value: 'INV-2026-0001'},
    {label: 'Votre référence', value: 'PO-0042', prose: true},
    {label: 'Devise', value: 'EUR'},
  ])
  expect(data.totals.at(-1)).toEqual({
    label: 'Montant à rembourser',
    value: '90,75 €',
    strong: true,
  })
  expect(data.payment).toEqual([])
  expect(data.footer).toBe('Note de crédit CN-2026-0001')
})

test('text is cleaned: entities, VAT numbers, units, empty references and terms', async () => {
  const ubl = parseUbl((await fixture('invoice-two-rates.xml')).toString())
  ubl.buyerReference = 'N/A'
  ubl.supplier.name = 'Exemple &amp; Fils'
  ubl.supplier.legalName = 'Exemple &amp; Fils'
  ubl.supplier.vat = 'be 0000.000-097'
  ubl.supplier.street = 'Rue de l&apos;Exemple 1'
  ubl.lines = [
    {
      ...ubl.lines[0]!,
      name: 'Frais de gestion',
      description: 'Pour l&apos;année écoulée',
      quantity: '1.000',
      unitCode: '1I',
      unitPrice: '30',
      vatPercent: '21.00',
    },
    {...ubl.lines[1]!, name: 'Livre', description: 'Livre'},
  ]
  ubl.notes = ['&quot;Merci&quot;', '  ']
  ubl.payment.terms = 'Conditions de paiement : 30 jours'
  const data = eInvoiceData(ubl, 'x.xml')
  expect(data.fields.map((field) => field.label)).not.toContain(
    'Votre référence'
  )
  expect(data.parties[0]).toEqual([
    {label: 'Fournisseur', value: 'Exemple & Fils', strong: true},
    {
      label: 'Adresse du fournisseur',
      value: ["Rue de l'Exemple 1", '1000 Exempleville', 'Belgique'],
      prose: true,
    },
    {label: 'N° TVA du fournisseur', value: 'BE0000000097'},
  ])
  expect(data.lines).toEqual([
    {
      name: 'Frais de gestion',
      description: "Pour l'année écoulée",
      quantity: '1',
      unitPrice: '30,00 €',
      vat: '21 %',
      net: '800,00 €',
    },
    {
      name: 'Livre',
      quantity: '2',
      unitPrice: '25,00 €',
      vat: '6 %',
      net: '50,00 €',
    },
  ])
  expect(data.notes).toEqual(['"Merci"'])
  expect(data.payment.at(-1)).toEqual({
    label: 'Conditions de paiement',
    value: '30 jours',
    prose: true,
  })

  // Terms that only repeat the payment id say nothing.
  ubl.payment.terms = '123/4567/89002'
  expect(eInvoiceData(ubl, 'x.xml').payment.map((f) => f.label)).toEqual([
    'IBAN',
    'BIC',
    'Titulaire du compte',
    'Communication structurée',
  ])
})

test('a total that is zero is left out, and one that is not is shown in order', async () => {
  const ubl = parseUbl((await fixture('invoice-two-rates.xml')).toString())
  ubl.totals = {
    ...ubl.totals,
    allowances: '0.00',
    charges: '0',
    prepaid: '0.00',
    rounding: '0.00',
  }
  expect(eInvoiceData(ubl, 'x.xml').totals.map((t) => t.label)).toEqual([
    'Total HTVA',
    'Total TVA',
    'Total TVAC',
    'Montant à payer',
  ])
  ubl.totals = {
    lines: '850.00',
    allowances: '50.00',
    charges: '10.00',
    taxExclusive: '810.00',
    tax: '163.00',
    taxInclusive: '973.00',
    prepaid: '73.00',
    rounding: '0.01',
    payable: '900.01',
  }
  expect(eInvoiceData(ubl, 'x.xml').totals).toEqual([
    {label: 'Total HTVA des lignes', value: '850,00 €'},
    {label: 'Remises', value: '-50,00 €'},
    {label: 'Frais', value: '10,00 €'},
    {label: 'Total HTVA', value: '810,00 €'},
    {label: 'Total TVA', value: '163,00 €'},
    {label: 'Total TVAC', value: '973,00 €'},
    {label: 'Déjà payé', value: '-73,00 €'},
    {label: 'Arrondi', value: '0,01 €'},
    {label: 'Montant à payer', value: '900,01 €', strong: true},
  ])
})

test('a payment id that is not an OGM is printed as it is', async () => {
  const xml = await fixture('invoice-embedded-pdf.xml')
  const data = eInvoiceData(parseUbl(xml.toString()), 'x.xml')
  expect(data.payment).toEqual([
    {label: 'IBAN', value: 'BE71 0961 2345 6769'},
    {label: 'Communication', value: 'INV-2026-0003'},
  ])
})

test('the extracted text keeps each label with its value', async () => {
  const xml = await fixture('invoice-two-rates.xml')
  const pdf = await renderEInvoice(parseUbl(xml.toString()), xml, 'x.xml')
  const lines = await pdfText(pdf)
  for (const line of [
    'Numéro de facture : INV-2026-0001',
    'Date de facture : 2026-03-02',
    "Date d'échéance : 2026-04-01",
    'Devise : EUR',
    'Fournisseur : Exemple Fournisseur SRL',
    "Adresse du fournisseur : Rue de l'Exemple 1",
    'N° TVA du fournisseur : BE0000000097',
    'Client : Client Fictif SA',
    'N° TVA du client : BE0000000196',
    'Total HTVA : 850,00 €',
    'Total TVA : 171,00 €',
    'Total TVAC : 1021,00 €',
    'Montant à payer : 1021,00 €',
    'IBAN : BE68 5390 0754 7034',
    'Communication structurée : +++123/4567/89002+++',
    'Facture INV-2026-0001 Page 1 / 1',
  ]) {
    // xpdf's pdftotext, unlike poppler's, which Paperless uses, may put a
    // table row on the same line as a field: the field must still start it.
    expect(
      lines.some((text) => text === line || text.startsWith(`${line} `)),
      line
    ).toBe(true)
  }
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
    // DejaVu Sans for text, from fonts/; DejaVu Sans Mono for numbers. Nothing
    // else, so no system font slipped in.
    const fonts = new Set(
      [...raw.matchAll(/\/BaseFont\/[A-Z]{6}\+([\w-]+)/g)].map((m) => m[1])
    )
    expect([...fonts]).toEqual(
      expect.arrayContaining([
        'DejaVuSans',
        'DejaVuSans-Bold',
        'DejaVuSansMono',
      ])
    )
    for (const font of fonts)
      expect(font).toMatch(/^DejaVuSans(Mono)?(-Bold)?$/)
    const attached = attachments(pdf)
    expect([...attached.keys()]).toEqual([name])
    expect(attached.get(name)?.relationship).toBe('Source')
    expect(attached.get(name)?.bytes.equals(xml)).toBe(true)
  }
)
