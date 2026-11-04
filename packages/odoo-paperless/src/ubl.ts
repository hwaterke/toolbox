import {DOMParser, type Element, onErrorStopParsing} from '@xmldom/xmldom'

/**
 * A Peppol BIS 3 invoice or credit note, holding what the `E-invoice` template
 * and the sync need. Amounts are decimal strings exactly as the XML writes
 * them, `1021.00`, and positive on a credit note too: the kind gives the sign.
 */
export interface Ubl {
  kind: 'invoice' | 'credit-note'
  id: string
  /** YYYY-MM-DD, as every date here. */
  issueDate: string
  dueDate?: string
  currency: string
  /** Order or buyer reference, as the buyer asked for it. */
  buyerReference?: string
  /** The invoices a credit note credits. */
  invoiceReferences: string[]
  supplier: Party
  customer: Party
  lines: Line[]
  vat: VatSubtotal[]
  totals: Totals
  payment: Payment
  /** The document's free-text notes, in order. */
  notes: string[]
}

export interface Party {
  /** The trading name, or the legal name when there is none. */
  name: string
  legalName?: string
  vat?: string
  street?: string
  additionalStreet?: string
  postalCode?: string
  city?: string
  /** ISO 3166-1 alpha-2. */
  country?: string
}

export interface Line {
  id: string
  name: string
  description?: string
  quantity: string
  /** UN/ECE Recommendation 20, such as `C62` (one) or `HUR` (hour). */
  unitCode?: string
  unitPrice: string
  net: string
  vatCategory: string
  vatPercent?: string
}

export interface VatSubtotal {
  /** UNCL5305: `S` standard, `Z` zero, `E` exempt, `AE` reverse charge, … */
  category: string
  percent?: string
  taxable: string
  tax: string
  exemptionReason?: string
}

export interface Totals {
  /** The sum of the lines. */
  lines: string
  allowances?: string
  charges?: string
  taxExclusive: string
  tax: string
  taxInclusive: string
  prepaid?: string
  rounding?: string
  payable: string
}

export interface Payment {
  iban?: string
  bic?: string
  accountName?: string
  /** The structured communication or remittance text, as written. */
  paymentId?: string
  terms?: string
}

const NS = {
  Invoice: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
  CreditNote: 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2',
  cac: 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  cbc: 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
} as const

/** Reads a UBL invoice or credit note. Throws when it is not one. */
export function parseUbl(xml: string): Ubl {
  const {doc, kind} = readRoot(xml)
  const lineName = kind === 'invoice' ? 'InvoiceLine' : 'CreditNoteLine'
  const quantityName =
    kind === 'invoice' ? 'cbc:InvoicedQuantity' : 'cbc:CreditedQuantity'
  const id = doc.text('cbc:ID')
  const currency = doc.text('cbc:DocumentCurrencyCode')

  // A second TaxTotal may give the VAT in another currency, without
  // subtotals. The one in the document's currency is the one that counts.
  const taxTotals = doc.all('cac:TaxTotal')
  const taxTotal =
    taxTotals.find(
      (total) => total.get('cbc:TaxAmount')?.attr('currencyID') === currency
    ) ?? doc.one('cac:TaxTotal')

  // The account to pay is on the first payment means that names one.
  const means = doc.all('cac:PaymentMeans')
  const paid = means.find((m) => m.get('cac:PayeeFinancialAccount')) ?? means[0]
  const monetary = doc.one('cac:LegalMonetaryTotal')

  return defined({
    kind,
    id,
    issueDate: doc.text('cbc:IssueDate'),
    dueDate:
      doc.optional('cbc:DueDate') ??
      means.map((m) => m.optional('cbc:PaymentDueDate')).find(Boolean),
    currency,
    buyerReference: doc.optional('cbc:BuyerReference'),
    invoiceReferences: doc
      .all('cac:BillingReference')
      .map((ref) => ref.optional('cac:InvoiceDocumentReference', 'cbc:ID'))
      .filter((id) => id !== undefined),
    supplier: party(doc.one('cac:AccountingSupplierParty', 'cac:Party')),
    customer: party(doc.one('cac:AccountingCustomerParty', 'cac:Party')),
    lines: doc.all(`cac:${lineName}`).map((line) =>
      defined({
        id: line.text('cbc:ID'),
        name: line.text('cac:Item', 'cbc:Name'),
        description: line.optional('cac:Item', 'cbc:Description'),
        quantity: line.text(quantityName),
        unitCode: line.get(quantityName)?.attr('unitCode'),
        unitPrice: line.text('cac:Price', 'cbc:PriceAmount'),
        net: line.text('cbc:LineExtensionAmount'),
        vatCategory: line.text(
          'cac:Item',
          'cac:ClassifiedTaxCategory',
          'cbc:ID'
        ),
        vatPercent: line.optional(
          'cac:Item',
          'cac:ClassifiedTaxCategory',
          'cbc:Percent'
        ),
      })
    ),
    vat: taxTotal.all('cac:TaxSubtotal').map((subtotal) =>
      defined({
        category: subtotal.text('cac:TaxCategory', 'cbc:ID'),
        percent: subtotal.optional('cac:TaxCategory', 'cbc:Percent'),
        taxable: subtotal.text('cbc:TaxableAmount'),
        tax: subtotal.text('cbc:TaxAmount'),
        exemptionReason: subtotal.optional(
          'cac:TaxCategory',
          'cbc:TaxExemptionReason'
        ),
      })
    ),
    totals: defined({
      lines: monetary.text('cbc:LineExtensionAmount'),
      allowances: monetary.optional('cbc:AllowanceTotalAmount'),
      charges: monetary.optional('cbc:ChargeTotalAmount'),
      taxExclusive: monetary.text('cbc:TaxExclusiveAmount'),
      tax: taxTotal.text('cbc:TaxAmount'),
      taxInclusive: monetary.text('cbc:TaxInclusiveAmount'),
      prepaid: monetary.optional('cbc:PrepaidAmount'),
      rounding: monetary.optional('cbc:PayableRoundingAmount'),
      payable: monetary.text('cbc:PayableAmount'),
    }),
    payment: defined({
      iban: paid?.optional('cac:PayeeFinancialAccount', 'cbc:ID'),
      bic: paid?.optional(
        'cac:PayeeFinancialAccount',
        'cac:FinancialInstitutionBranch',
        'cbc:ID'
      ),
      accountName: paid?.optional('cac:PayeeFinancialAccount', 'cbc:Name'),
      paymentId: paid?.optional('cbc:PaymentID'),
      terms: doc.optional('cac:PaymentTerms', 'cbc:Note'),
    }),
    notes: doc.all('cbc:Note').map((note) => note.value()),
  })
}

/** A PDF attached to a UBL document, decoded. */
export interface EmbeddedPdf {
  filename?: string
  bytes: Buffer
}

/**
 * The PDFs attached to a UBL invoice or credit note, in document order, byte
 * for byte. Throws when one is not valid base64 or not a PDF.
 */
export function embeddedPdfs(xml: string): EmbeddedPdf[] {
  const {doc} = readRoot(xml)
  return doc.all('cac:AdditionalDocumentReference').flatMap((ref) => {
    const node = ref.get('cac:Attachment', 'cbc:EmbeddedDocumentBinaryObject')
    if (node?.attr('mimeCode')?.toLowerCase() !== 'application/pdf') return []
    const filename = node.attr('filename')
    const name = filename ?? node.path
    // Base64 in UBL is often wrapped. Buffer.from skips any character it
    // does not know, so check first rather than decode garbage.
    const base64 = node.value().replace(/\s+/g, '')
    if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
      throw new Error(`embedded ${name} is not valid base64`)
    }
    const bytes = Buffer.from(base64, 'base64')
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw new Error(
        `embedded ${name} is marked application/pdf but is not a PDF`
      )
    }
    return [filename === undefined ? {bytes} : {filename, bytes}]
  })
}

/** The root of a UBL invoice or credit note, and which of the two it is. */
function readRoot(xml: string): {doc: UblNode; kind: Ubl['kind']} {
  let root: Element | null
  try {
    root = new DOMParser({onError: onErrorStopParsing}).parseFromString(
      xml,
      'text/xml'
    ).documentElement
  } catch (error) {
    throw new Error(`not well-formed XML: ${(error as Error).message}`)
  }
  if (root === null) throw new Error('not well-formed XML: no root element')
  if (root.namespaceURI === NS.Invoice && root.localName === 'Invoice') {
    return {doc: new UblNode(root, 'Invoice'), kind: 'invoice'}
  }
  if (root.namespaceURI === NS.CreditNote && root.localName === 'CreditNote') {
    return {doc: new UblNode(root, 'CreditNote'), kind: 'credit-note'}
  }
  throw new Error(
    `not a UBL invoice or credit note: the root element is ${root.localName} in ${root.namespaceURI ?? 'no namespace'}`
  )
}

function party(node: UblNode): Party {
  const legalName = node.optional(
    'cac:PartyLegalEntity',
    'cbc:RegistrationName'
  )
  const name = node.optional('cac:PartyName', 'cbc:Name') ?? legalName
  if (name === undefined) {
    throw new Error(
      `${node.path} has neither cac:PartyName nor cac:PartyLegalEntity/cbc:RegistrationName`
    )
  }
  // A party can be registered for more than one tax; VAT is the one wanted.
  const vat = node
    .all('cac:PartyTaxScheme')
    .find((scheme) => scheme.optional('cac:TaxScheme', 'cbc:ID') === 'VAT')
    ?.optional('cbc:CompanyID')
  return defined({
    name,
    legalName,
    vat,
    street: node.optional('cac:PostalAddress', 'cbc:StreetName'),
    additionalStreet: node.optional(
      'cac:PostalAddress',
      'cbc:AdditionalStreetName'
    ),
    postalCode: node.optional('cac:PostalAddress', 'cbc:PostalZone'),
    city: node.optional('cac:PostalAddress', 'cbc:CityName'),
    country: node.optional(
      'cac:PostalAddress',
      'cac:Country',
      'cbc:IdentificationCode'
    ),
  })
}

/**
 * An element, and the path that led to it for error messages. Steps are
 * `cac:Name` or `cbc:Name`; the prefix stands for the UBL namespace, whatever
 * prefix the file itself uses.
 */
class UblNode {
  readonly element: Element
  readonly path: string

  constructor(element: Element, path: string) {
    this.element = element
    this.path = path
  }

  /** Every direct child for this step. */
  all(step: string): UblNode[] {
    const [prefix, name] = step.split(':') as ['cac' | 'cbc', string]
    const found: UblNode[] = []
    for (let n = this.element.firstChild; n !== null; n = n.nextSibling) {
      const element = n as Element
      if (element.namespaceURI === NS[prefix] && element.localName === name) {
        found.push(new UblNode(element, `${this.path}/${step}`))
      }
    }
    return found
  }

  /** The first element along the path, or undefined. */
  get(...steps: string[]): UblNode | undefined {
    return steps.reduce<UblNode | undefined>(
      (node, step) => node?.all(step)[0],
      this
    )
  }

  /** The element along the path, which must be there. */
  one(...steps: string[]): UblNode {
    const node = this.get(...steps)
    if (node === undefined) {
      throw new Error(`no ${[this.path, ...steps].join('/')}`)
    }
    return node
  }

  /** The trimmed text along the path, which must be there and not empty. */
  text(...steps: string[]): string {
    const value = this.optional(...steps)
    if (value === undefined) {
      throw new Error(`no ${[this.path, ...steps].join('/')}`)
    }
    return value
  }

  /** The trimmed text along the path, or undefined when absent or empty. */
  optional(...steps: string[]): string | undefined {
    const value = this.get(...steps)?.value()
    return value === '' ? undefined : value
  }

  value(): string {
    return (this.element.textContent ?? '').trim()
  }

  attr(name: string): string | undefined {
    return this.element.getAttribute(name) ?? undefined
  }
}

/** The same object, without its undefined fields. */
function defined<T extends object>(fields: T): T {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined)
  ) as T
}
