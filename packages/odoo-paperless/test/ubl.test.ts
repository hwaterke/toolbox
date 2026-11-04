import {readFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {expect, test} from 'vitest'
import {embeddedPdfs, parseUbl, type Party, type Ubl} from '../src/ubl.ts'

const DIR = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  'fixtures'
)
const fixture = (name: string) => readFile(nodePath.join(DIR, name), 'utf8')

const SUPPLIER: Party = {
  name: 'Exemple Fournisseur SRL',
  legalName: 'Exemple Fournisseur SRL',
  vat: 'BE0000000097',
  street: "Rue de l'Exemple 1",
  postalCode: '1000',
  city: 'Exempleville',
  country: 'BE',
}
const CUSTOMER: Party = {
  name: 'Client Fictif SA',
  legalName: 'Client Fictif SA',
  vat: 'BE0000000196',
  street: 'Avenue du Test 22',
  postalCode: '4000',
  city: 'Testbourg',
  country: 'BE',
}
const vat21 = (taxable: string, tax: string) => ({
  category: 'S',
  percent: '21',
  taxable,
  tax,
})

test('an invoice with two VAT rates, an IBAN and an OGM', async () => {
  expect(parseUbl(await fixture('invoice-two-rates.xml'))).toEqual({
    kind: 'invoice',
    id: 'INV-2026-0001',
    issueDate: '2026-03-02',
    dueDate: '2026-04-01',
    currency: 'EUR',
    buyerReference: 'PO-0042',
    invoiceReferences: [],
    supplier: SUPPLIER,
    customer: {...CUSTOMER, additionalStreet: 'Boîte 3'},
    lines: [
      {
        id: '1',
        name: 'Conseil',
        quantity: '10',
        unitCode: 'HUR',
        unitPrice: '80.00',
        net: '800.00',
        vatCategory: 'S',
        vatPercent: '21',
      },
      {
        id: '2',
        name: 'Livre technique',
        quantity: '2',
        unitCode: 'C62',
        unitPrice: '25.00',
        net: '50.00',
        vatCategory: 'S',
        vatPercent: '6',
      },
    ],
    vat: [
      vat21('800.00', '168.00'),
      {category: 'S', percent: '6', taxable: '50.00', tax: '3.00'},
    ],
    totals: {
      lines: '850.00',
      taxExclusive: '850.00',
      tax: '171.00',
      taxInclusive: '1021.00',
      payable: '1021.00',
    },
    payment: {
      iban: 'BE68539007547034',
      bic: 'EXMPBEBB',
      accountName: 'Exemple Fournisseur SRL',
      paymentId: '+++123/4567/89002+++',
      terms: '30 jours date de facture',
    },
    notes: ['Merci pour votre confiance.'],
  } satisfies Ubl)
})

test('a credit note, with the invoice it credits and positive amounts', async () => {
  expect(parseUbl(await fixture('credit-note.xml'))).toEqual({
    kind: 'credit-note',
    id: 'CN-2026-0001',
    issueDate: '2026-03-16',
    currency: 'EUR',
    buyerReference: 'PO-0042',
    invoiceReferences: ['INV-2026-0001'],
    supplier: SUPPLIER,
    customer: CUSTOMER,
    lines: [
      {
        id: '1',
        name: 'Conseil, heures non prestées',
        quantity: '1.5',
        unitCode: 'HUR',
        unitPrice: '50.00',
        net: '75.00',
        vatCategory: 'S',
        vatPercent: '21',
      },
    ],
    vat: [vat21('75.00', '15.75')],
    totals: {
      lines: '75.00',
      taxExclusive: '75.00',
      tax: '15.75',
      taxInclusive: '90.75',
      payable: '90.75',
    },
    payment: {},
    notes: ['Remboursement partiel de la facture INV-2026-0001.'],
  } satisfies Ubl)
})

test('an invoice that embeds a PDF, paid by direct debit to an IBAN', async () => {
  const ubl = parseUbl(await fixture('invoice-embedded-pdf.xml'))
  expect(ubl).toMatchObject({
    kind: 'invoice',
    id: 'INV-2026-0003',
    issueDate: '2026-04-10',
    dueDate: '2026-05-10',
    supplier: {
      name: 'Imaginair Leverancier BV',
      vat: 'BE0000000295',
      city: 'Proefdorp',
    },
    vat: [vat21('100.00', '21.00')],
    totals: {payable: '121.00'},
    payment: {iban: 'BE71096123456769', paymentId: 'INV-2026-0003'},
    notes: [],
  })
  expect(ubl.payment.bic).toBeUndefined()
})

test('the fewest elements, under other prefixes, are read by namespace', async () => {
  expect(parseUbl(await fixture('invoice-minimal.xml'))).toEqual({
    kind: 'invoice',
    id: 'INV-2026-0004',
    issueDate: '2026-05-04',
    currency: 'EUR',
    buyerReference: 'n/a',
    invoiceReferences: [],
    supplier: {
      name: 'Petit Prestataire SRL',
      legalName: 'Petit Prestataire SRL',
      vat: 'BE0000000394',
      country: 'BE',
    },
    customer: {
      name: 'Client Fictif SA',
      legalName: 'Client Fictif SA',
      country: 'BE',
    },
    lines: [
      {
        id: '1',
        name: 'Intervention',
        quantity: '1',
        unitCode: 'C62',
        unitPrice: '40.00',
        net: '40.00',
        vatCategory: 'S',
        vatPercent: '21',
      },
    ],
    vat: [vat21('40.00', '8.40')],
    totals: {
      lines: '40.00',
      taxExclusive: '40.00',
      tax: '8.40',
      taxInclusive: '48.40',
      payable: '48.40',
    },
    payment: {terms: 'Payable à réception'},
    notes: [],
  } satisfies Ubl)
})

/** The minimal invoice with one piece of text replaced, which must be there. */
async function minimalWith(from: string, to: string): Promise<Ubl> {
  const xml = await fixture('invoice-minimal.xml')
  expect(xml).toContain(from)
  return parseUbl(xml.replace(from, to))
}

test('the due date can come from the payment means', async () => {
  const ubl = await minimalWith(
    '<a:PaymentTerms>',
    `<a:PaymentMeans>
       <b:PaymentMeansCode>30</b:PaymentMeansCode>
       <b:PaymentDueDate>2026-06-03</b:PaymentDueDate>
     </a:PaymentMeans>
     <a:PaymentTerms>`
  )
  expect(ubl.dueDate).toBe('2026-06-03')
})

test('the VAT comes from the tax total in the document currency', async () => {
  const ubl = await minimalWith(
    '<a:TaxTotal>',
    `<a:TaxTotal><b:TaxAmount currencyID="USD">9.10</b:TaxAmount></a:TaxTotal>
     <a:TaxTotal>`
  )
  expect(ubl.totals.tax).toBe('8.40')
  expect(ubl.vat).toEqual([vat21('40.00', '8.40')])
})

test('a party goes by its trading name, else by its legal name', async () => {
  const ubl = await minimalWith(
    '<a:PostalAddress>',
    '<a:PartyName><b:Name>Petit Nom</b:Name></a:PartyName><a:PostalAddress>'
  )
  expect(ubl.supplier.name).toBe('Petit Nom')
  expect(ubl.supplier.legalName).toBe('Petit Prestataire SRL')
  expect(ubl.customer.name).toBe('Client Fictif SA')
})

test('the VAT number is the one under the VAT scheme', async () => {
  const ubl = await minimalWith(
    '<a:PartyTaxScheme>',
    `<a:PartyTaxScheme>
       <b:CompanyID>XX-1</b:CompanyID>
       <a:TaxScheme><b:ID>GST</b:ID></a:TaxScheme>
     </a:PartyTaxScheme>
     <a:PartyTaxScheme>`
  )
  expect(ubl.supplier.vat).toBe('BE0000000394')
})

test('what is not a UBL invoice is an error that says why', async () => {
  const cases: [string, string][] = [
    ['', 'not well-formed XML: missing root element'],
    ['<a>', 'not well-formed XML: unclosed xml tag(s): a'],
    [
      '<Invoice/>',
      'not a UBL invoice or credit note: the root element is Invoice in no namespace',
    ],
    [
      '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"/>',
      'not a UBL invoice or credit note: the root element is Invoice in urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2',
    ],
    [
      '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"/>',
      'no Invoice/cbc:ID',
    ],
  ]
  for (const [xml, message] of cases) {
    expect(() => parseUbl(xml), xml).toThrow(message)
  }
})

test('a missing required element is named by its path', async () => {
  await expect(
    minimalWith('<b:Name>Intervention</b:Name>', '')
  ).rejects.toThrow('no Invoice/cac:InvoiceLine/cac:Item/cbc:Name')
  await expect(
    minimalWith('<b:RegistrationName>Client Fictif SA</b:RegistrationName>', '')
  ).rejects.toThrow(
    'Invoice/cac:AccountingCustomerParty/cac:Party has neither cac:PartyName nor cac:PartyLegalEntity/cbc:RegistrationName'
  )
})

/** An attachment, as the minimal invoice would carry it. */
const attachment = (mimeCode: string, base64: string, filename = 'a.pdf') =>
  `<a:AdditionalDocumentReference>
     <b:ID>1</b:ID>
     <a:Attachment>
       <b:EmbeddedDocumentBinaryObject mimeCode="${mimeCode}" filename="${filename}">${base64}</b:EmbeddedDocumentBinaryObject>
     </a:Attachment>
   </a:AdditionalDocumentReference>`
const SUPPLIER_TAG = '<a:AccountingSupplierParty>'
const base64 = (text: string) => Buffer.from(text).toString('base64')

async function minimalXmlWith(...attachments: string[]): Promise<string> {
  const xml = await fixture('invoice-minimal.xml')
  expect(xml).toContain(SUPPLIER_TAG)
  return xml.replace(SUPPLIER_TAG, `${attachments.join('')}${SUPPLIER_TAG}`)
}

test('the embedded PDF comes out byte for byte, through wrapped base64', async () => {
  const pdfs = embeddedPdfs(await fixture('invoice-embedded-pdf.xml'))
  const expected = await readFile(
    nodePath.join(DIR, 'invoice-embedded-pdf.pdf')
  )
  expect(pdfs).toHaveLength(1)
  expect(pdfs[0]?.filename).toBe('INV-2026-0003.pdf')
  expect(pdfs[0]?.bytes.equals(expected)).toBe(true)
})

test('the other fixtures embed no PDF', async () => {
  for (const name of [
    'invoice-two-rates.xml',
    'credit-note.xml',
    'invoice-minimal.xml',
  ]) {
    expect(embeddedPdfs(await fixture(name)), name).toEqual([])
  }
})

test('every PDF comes out in order, and other attachments are left', async () => {
  const xml = await minimalXmlWith(
    attachment('application/pdf', base64('%PDF-1.4 first'), 'first.pdf'),
    attachment('image/png', base64('not a pdf'), 'logo.png'),
    attachment('APPLICATION/PDF', base64('%PDF-1.7 second'), 'second.pdf')
  )
  expect(
    embeddedPdfs(xml).map(({filename, bytes}) => [filename, String(bytes)])
  ).toEqual([
    ['first.pdf', '%PDF-1.4 first'],
    ['second.pdf', '%PDF-1.7 second'],
  ])
})

test('an attachment that does not decode to a PDF is an error', async () => {
  const garbled = await minimalXmlWith(
    attachment('application/pdf', 'JVBER*i0x')
  )
  expect(() => embeddedPdfs(garbled)).toThrow(
    'embedded a.pdf is not valid base64'
  )
  const notPdf = await minimalXmlWith(
    attachment('application/pdf', base64('<html>'))
  )
  expect(() => embeddedPdfs(notPdf)).toThrow(
    'embedded a.pdf is marked application/pdf but is not a PDF'
  )
})
