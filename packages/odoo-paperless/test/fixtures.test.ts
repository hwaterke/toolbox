import {readdir, readFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {DOMParser, type Element, onErrorStopParsing} from '@xmldom/xmldom'
import {expect, test} from 'vitest'

// Holds the hand-written fixtures to what the parser and the template rely on:
// well-formed Peppol BIS 3, sums that add up, and nothing real (T10).

const DIR = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  'fixtures'
)
const NS = {
  Invoice: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
  CreditNote: 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2',
  cac: 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  cbc: 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
}
const PEPPOL_BIS_3 =
  'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0'

const files = (await readdir(DIR)).filter((name) => name.endsWith('.xml'))

/** The direct children of `parent` with this namespace and local name. */
function children(parent: Element, ns: string, name: string): Element[] {
  const found: Element[] = []
  for (let node = parent.firstChild; node !== null; node = node.nextSibling) {
    const element = node as Element
    if (element.namespaceURI === ns && element.localName === name) {
      found.push(element)
    }
  }
  return found
}

/** The one direct child at the end of this path of `cac`/`cbc` names. */
function at(parent: Element, ...path: string[]): Element {
  let element = parent
  for (const step of path) {
    const [prefix, name] = step.split(':') as ['cac' | 'cbc', string]
    const found = children(element, NS[prefix], name)
    expect(found, step).toHaveLength(1)
    element = found[0] as Element
  }
  return element
}

const text = (parent: Element, ...path: string[]) =>
  (at(parent, ...path).textContent ?? '').trim()
const cents = (parent: Element, ...path: string[]) =>
  Math.round(Number(text(parent, ...path)) * 100)
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

async function load(file: string): Promise<Element> {
  const xml = await readFile(nodePath.join(DIR, file), 'utf8')
  const document = new DOMParser({onError: onErrorStopParsing}).parseFromString(
    xml,
    'text/xml'
  )
  return document.documentElement as Element
}

test('there are the four fixtures the plan asks for', () => {
  expect(files.sort()).toEqual([
    'credit-note.xml',
    'invoice-embedded-pdf.xml',
    'invoice-minimal.xml',
    'invoice-two-rates.xml',
  ])
})

test.each(files)('%s is Peppol BIS 3 with the right root', async (file) => {
  const root = await load(file)
  const kind = root.localName as 'Invoice' | 'CreditNote'
  expect(['Invoice', 'CreditNote']).toContain(kind)
  expect(root.namespaceURI).toBe(NS[kind])
  expect(text(root, 'cbc:CustomizationID')).toBe(PEPPOL_BIS_3)
  expect(text(root, `cbc:${kind}TypeCode`)).toBe(
    kind === 'Invoice' ? '380' : '381'
  )
})

test.each(files)('%s has sums that add up', async (file) => {
  const root = await load(file)
  const kind = root.localName
  const lines = children(root, NS.cac, `${kind}Line`)
  expect(lines.length).toBeGreaterThan(0)
  const total = at(root, 'cac:LegalMonetaryTotal')
  const net = cents(total, 'cbc:LineExtensionAmount')
  expect(sum(lines.map((line) => cents(line, 'cbc:LineExtensionAmount')))).toBe(
    net
  )
  expect(cents(total, 'cbc:TaxExclusiveAmount')).toBe(net)

  const taxTotal = at(root, 'cac:TaxTotal')
  const subtotals = children(taxTotal, NS.cac, 'TaxSubtotal')
  for (const subtotal of subtotals) {
    const percent = Number(text(subtotal, 'cac:TaxCategory', 'cbc:Percent'))
    expect(cents(subtotal, 'cbc:TaxAmount')).toBe(
      Math.round((cents(subtotal, 'cbc:TaxableAmount') * percent) / 100)
    )
  }
  expect(sum(subtotals.map((s) => cents(s, 'cbc:TaxableAmount')))).toBe(net)
  const tax = cents(taxTotal, 'cbc:TaxAmount')
  expect(sum(subtotals.map((s) => cents(s, 'cbc:TaxAmount')))).toBe(tax)
  expect(cents(total, 'cbc:TaxInclusiveAmount')).toBe(net + tax)
  expect(cents(total, 'cbc:PayableAmount')).toBe(net + tax)
})

test.each(files)('%s has only synthetic VAT numbers', async (file) => {
  const root = await load(file)
  const ids = Array.from(root.getElementsByTagNameNS(NS.cbc, 'CompanyID'))
  expect(ids.length).toBeGreaterThan(0)
  for (const id of ids) {
    expect(id.textContent).toMatch(/^(BE)?0000000\d{3}$/)
  }
})

test('the two-rate invoice has two VAT rates, an IBAN and an OGM', async () => {
  const root = await load('invoice-two-rates.xml')
  const rates = children(at(root, 'cac:TaxTotal'), NS.cac, 'TaxSubtotal').map(
    (subtotal) => text(subtotal, 'cac:TaxCategory', 'cbc:Percent')
  )
  expect(rates).toEqual(['21', '6'])
  expect(text(root, 'cac:PaymentMeans', 'cbc:PaymentID')).toBe(
    '+++123/4567/89002+++'
  )
  expect(
    text(root, 'cac:PaymentMeans', 'cac:PayeeFinancialAccount', 'cbc:ID')
  ).toBe('BE68539007547034')
})

test('only the embedded-pdf invoice carries a PDF', async () => {
  for (const file of files) {
    const root = await load(file)
    const objects = root.getElementsByTagNameNS(
      NS.cbc,
      'EmbeddedDocumentBinaryObject'
    )
    expect(objects.length, file).toBe(
      file === 'invoice-embedded-pdf.xml' ? 1 : 0
    )
    if (objects.length === 1) {
      expect(objects[0]?.getAttribute('mimeCode')).toBe('application/pdf')
    }
  }
})
