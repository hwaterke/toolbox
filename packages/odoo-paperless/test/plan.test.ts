import {describe, expect, test} from 'vitest'
import type {MoveFiles} from '../src/files.ts'
import type {Move} from '../src/odoo.ts'
import type {PaperlessDocument, Schema} from '../src/paperless.ts'
import {
  amountOf,
  invoiceNumber,
  normalizeNumber,
  planMove,
  type PaperlessState,
} from '../src/plan.ts'

// Synthetic moves, partners and documents (T10).
const SCHEMA: Schema = {
  documentTypes: {invoice: 1, creditNote: 2, eInvoice: 3},
  customFields: {odooId: 11, amount: 10, eInvoice: 12},
  tags: {company: 20, peppol: 21},
  storagePaths: {purchase: 30, sales: 31},
  correspondents: new Map([
    ['Exemple Fournisseur', 40],
    ['Client Fictif', 41],
  ]),
}
const CONFIG = {
  customFields: {odooId: 'Odoo ID', amount: 'Amount', eInvoice: 'E-invoice'},
  correspondents: new Map([
    ['BE0000000097', 'Exemple Fournisseur'],
    ['BE0000000196', 'Client Fictif'],
  ]),
}

const BILL: Move = {
  id: 7,
  type: 'in_invoice',
  name: 'BILL/2026/03/0001',
  ref: 'F-2026-0042',
  date: '2026-03-02',
  partner: {id: 11, name: 'Exemple Fournisseur SRL', vat: 'BE 0000.000.097'},
  currency: 'EUR',
  amountTotal: 1021,
  invoicePdfId: undefined,
  mainAttachmentId: 31,
  ublId: 32,
  attachmentIds: [31],
}
const CUSTOMER_REFUND: Move = {
  ...BILL,
  id: 9,
  type: 'out_refund',
  name: 'RINV/2026/00002',
  ref: undefined,
  partner: {id: 12, name: 'Client Fictif SA', vat: 'BE0000000196'},
  amountTotal: 90.75,
}

const file = (name: string) => ({name, bytes: Buffer.from(name)})
const FILES: Record<MoveFiles['class'], MoveFiles> = {
  'pdf+xml': {
    class: 'pdf+xml',
    original: {...file('F-2026-0042.pdf'), from: 'odoo'},
    ubl: file('F-2026-0042.xml'),
    otherPdfs: [],
  },
  xml: {class: 'xml', ubl: file('F-2026-0042.xml'), otherPdfs: []},
  pdf: {
    class: 'pdf',
    original: {...file('F-2026-0042.pdf'), from: 'odoo'},
    otherPdfs: [],
  },
  none: {class: 'none', otherPdfs: []},
}
const NOTHING: PaperlessState = {linked: [], sameChecksum: [], candidates: []}

function doc(
  id: number,
  fields: Partial<PaperlessDocument> = {}
): PaperlessDocument {
  return {
    id,
    title: `scan ${id}`,
    correspondent: undefined,
    documentType: undefined,
    storagePath: undefined,
    tags: [],
    created: '2026-03-02',
    customFields: [],
    content: undefined,
    ...fields,
  }
}

const plan = (
  move: Move,
  files: MoveFiles,
  state: Partial<PaperlessState> = {}
) => planMove(move, files, {...NOTHING, ...state}, SCHEMA, CONFIG)

describe('the table of the plan, for a move not in Paperless yet', () => {
  test('PDF + XML: the original with the Amount, then its linked E-invoice', () => {
    expect(plan(BILL, FILES['pdf+xml'])).toEqual({
      status: 'act',
      original: {
        action: 'upload',
        metadata: {
          title: 'F-2026-0042',
          created: '2026-03-02',
          correspondent: 40,
          documentType: 1,
          storagePath: 30,
          tags: [20, 21],
          customFields: new Map<number, unknown>([
            [11, 7],
            [10, 'EUR1021.00'],
          ]),
        },
      },
      eInvoice: {
        action: 'upload',
        metadata: {
          title: 'F-2026-0042 (e-invoice)',
          created: '2026-03-02',
          correspondent: 40,
          documentType: 3,
          storagePath: 30,
          tags: [20, 21],
          customFields: new Map([[11, 7]]),
        },
        linkToNewOriginal: true,
      },
    })
  })

  test('XML only: the E-invoice alone, with the Amount', () => {
    const result = plan(BILL, FILES.xml)
    expect(result).toMatchObject({status: 'act'})
    expect(result).not.toHaveProperty('original')
    expect(result).toHaveProperty('eInvoice.action', 'upload')
    expect(result).toHaveProperty('eInvoice.linkToNewOriginal', false)
    expect(result).toHaveProperty(
      'eInvoice.metadata.customFields',
      new Map<number, unknown>([
        [11, 7],
        [10, 'EUR1021.00'],
      ])
    )
  })

  test('PDF only: the original alone, without the peppol tag', () => {
    const result = plan(BILL, FILES.pdf)
    expect(result).not.toHaveProperty('eInvoice')
    expect(result).toHaveProperty('original.action', 'upload')
    expect(result).toHaveProperty('original.metadata.tags', [20])
  })

  test('no file: nothing, reported as missing file', () => {
    expect(plan(BILL, FILES.none)).toEqual({
      status: 'failed',
      problems: [{kind: 'missing file'}],
    })
  })

  test('a customer credit note: Sales, Credit note, a negative Amount', () => {
    const result = plan(CUSTOMER_REFUND, FILES['pdf+xml'])
    expect(result).toHaveProperty('original.metadata.title', 'RINV/2026/00002')
    expect(result).toHaveProperty('original.metadata.documentType', 2)
    expect(result).toHaveProperty('original.metadata.storagePath', 31)
    expect(result).toHaveProperty('original.metadata.correspondent', 41)
    expect(result).toHaveProperty(
      'original.metadata.customFields',
      new Map<number, unknown>([
        [11, 9],
        [10, 'EUR-90.75'],
      ])
    )
    expect(result).toHaveProperty(
      'eInvoice.metadata.title',
      'RINV/2026/00002 (e-invoice)'
    )
  })
})

test('an unmapped partner fails the move, with its name and VAT number', () => {
  const stranger = {
    ...BILL,
    partner: {id: 5, name: 'Inconnu SA', vat: 'BE0000000295'},
  }
  expect(plan(stranger, FILES.none)).toEqual({
    status: 'failed',
    problems: [
      {kind: 'missing file'},
      {kind: 'unmapped partner', partner: 'Inconnu SA', vat: 'BE0000000295'},
    ],
  })
  const noVat = {...BILL, partner: {id: 5, name: 'Inconnu SA', vat: undefined}}
  expect(plan(noVat, FILES.pdf)).toEqual({
    status: 'failed',
    problems: [
      {kind: 'unmapped partner', partner: 'Inconnu SA', vat: undefined},
    ],
  })
})

test('the invoice number is ref on a bill and name on a customer invoice', () => {
  expect(invoiceNumber(BILL)).toBe('F-2026-0042')
  expect(invoiceNumber(CUSTOMER_REFUND)).toBe('RINV/2026/00002')
  expect(invoiceNumber({...CUSTOMER_REFUND, ref: 'PO 12'})).toBe(
    'RINV/2026/00002'
  )
  expect(invoiceNumber({...BILL, ref: undefined})).toBe('BILL/2026/03/0001')
})

test('a number is compared without spaces, slashes, dashes, dots or case', () => {
  expect(normalizeNumber('F 2026/00.42-a')).toBe('f20260042a')
  expect(normalizeNumber('RINV/2026/00002')).toBe(
    normalizeNumber('rinv 2026-00002')
  )
})

test('the Amount is signed: negative on a credit note', () => {
  expect(amountOf(BILL)).toBe('EUR1021.00')
  expect(amountOf({...BILL, type: 'in_refund', amountTotal: 0.5})).toBe(
    'EUR-0.50'
  )
})

describe('matching an existing document', () => {
  test('the same checksum: stamp Odoo ID, fill only the empty fields', () => {
    const scan = doc(100, {
      title: 'Facture',
      correspondent: 42,
      tags: [5],
      customFields: [{field: 10, value: 'EUR999.00'}],
    })
    const result = plan(BILL, FILES['pdf+xml'], {sameChecksum: [scan]})
    expect(result).toHaveProperty('original', {
      action: 'checksum match',
      document: scan,
      changes: {
        documentType: 1,
        storagePath: 30,
        customFields: new Map([[11, 7]]),
      },
      filled: ['document type', 'storage path', 'Odoo ID'],
    })
    // The original exists, so the E-invoice links to it and has no Amount.
    expect(result).toHaveProperty('eInvoice.linkToNewOriginal', false)
    expect(result).toHaveProperty(
      'eInvoice.metadata.customFields',
      new Map<number, unknown>([
        [11, 7],
        [12, [100]],
      ])
    )
  })

  test('a document of the correspondent that shows the number', () => {
    const other = doc(101, {content: 'Facture F-2026-0041'})
    const scan = doc(102, {content: 'Référence facture : F 2026 / 0042'})
    const result = plan(BILL, FILES.pdf, {candidates: [other, scan]})
    expect(result).toHaveProperty('original.action', 'content match')
    expect(result).toHaveProperty('original.document.id', 102)
    expect(result).toHaveProperty('original.filled', [
      'document type',
      'correspondent',
      'storage path',
      'tags',
      'Odoo ID',
      'Amount',
    ])
  })

  test('a document that already belongs to a move is no candidate', () => {
    const taken = doc(102, {
      content: 'F-2026-0042',
      customFields: [{field: 11, value: 8}],
    })
    expect(plan(BILL, FILES.pdf, {candidates: [taken]})).toHaveProperty(
      'original.action',
      'upload'
    )
  })

  test('the same file on another move is a conflict', () => {
    const taken = doc(100, {customFields: [{field: 11, value: 8}]})
    expect(plan(BILL, FILES.pdf, {sameChecksum: [taken]})).toEqual({
      status: 'failed',
      problems: [
        {
          kind: 'conflict',
          message:
            'documents 100 have the same file and belong to Odoo moves 8; check them in Paperless',
        },
      ],
    })
  })

  test('several matches are narrowed by date, then by amount', () => {
    const text = 'F-2026-0042'
    const otherDay = doc(101, {content: text, created: '2026-03-09'})
    const otherAmount = doc(102, {
      content: text,
      customFields: [{field: 10, value: 'EUR12.00'}],
    })
    const right = doc(103, {
      content: text,
      customFields: [{field: 10, value: 'EUR1021'}],
    })
    const result = plan(BILL, FILES.pdf, {
      candidates: [otherDay, otherAmount, right],
    })
    expect(result).toHaveProperty('original.document.id', 103)

    // Several with the same checksum (T5) are narrowed the same way.
    expect(
      plan(BILL, FILES.pdf, {sameChecksum: [otherDay, doc(104)]})
    ).toHaveProperty('original.document.id', 104)
  })

  test('a credit note typed in positive by hand still narrows on amount', () => {
    const refund = {...BILL, type: 'in_refund' as const, amountTotal: 90.75}
    const result = plan(refund, FILES.pdf, {
      candidates: [
        doc(101, {content: 'F-2026-0042'}),
        doc(102, {
          content: 'F-2026-0042',
          customFields: [{field: 10, value: 'EUR90.75'}],
        }),
      ],
    })
    expect(result).toHaveProperty('original.document.id', 102)
  })

  test('more than one left is ambiguous, with the candidates, and nothing is guessed', () => {
    const a = doc(101, {content: 'F-2026-0042'})
    const b = doc(102, {content: 'F-2026-0042', created: '2026-03-09'})
    const c = doc(103, {content: 'F-2026-0042'})
    expect(plan(BILL, FILES['pdf+xml'], {candidates: [a, b, c]})).toEqual({
      status: 'failed',
      problems: [{kind: 'ambiguous', candidates: [101, 103]}],
    })
  })

  test('a narrowing step that would keep nothing is skipped', () => {
    const a = doc(101, {content: 'F-2026-0042', created: '2026-03-08'})
    const b = doc(102, {
      content: 'F-2026-0042',
      created: '2026-03-09',
      customFields: [{field: 10, value: 'EUR1021.00'}],
    })
    expect(plan(BILL, FILES.pdf, {candidates: [a, b]})).toHaveProperty(
      'original.document.id',
      102
    )
  })

  test('a bill with no ref is matched on its Odoo name, an empty number on nothing', () => {
    expect(
      plan({...BILL, ref: undefined}, FILES.pdf, {
        candidates: [doc(101, {content: 'BILL/2026/03/0001'})],
      })
    ).toHaveProperty('original.action', 'content match')
    expect(
      plan({...BILL, ref: ' / '}, FILES.pdf, {
        candidates: [doc(101, {content: 'anything'})],
      })
    ).toHaveProperty('original.action', 'upload')
  })
})

describe('a move seen before', () => {
  const original = doc(100, {
    correspondent: 40,
    documentType: 1,
    storagePath: 30,
    tags: [20, 21],
    customFields: [
      {field: 11, value: 7},
      {field: 10, value: 'EUR1021.00'},
      {field: 12, value: [200]},
    ],
  })
  const eInvoice = doc(200, {
    correspondent: 40,
    documentType: 3,
    storagePath: 30,
    tags: [20, 21],
    customFields: [
      {field: 11, value: 7},
      {field: 12, value: [100]},
    ],
  })

  test('everything in place: skip', () => {
    expect(
      plan(BILL, FILES['pdf+xml'], {linked: [original, eInvoice]})
    ).toEqual({
      status: 'skip',
      original: {action: 'linked', document: original, changes: {}, filled: []},
      eInvoice: {
        action: 'present',
        document: eInvoice,
        changes: {},
        filled: [],
      },
    })
  })

  test('a missing E-invoice is added, linked to the original', () => {
    const result = plan(BILL, FILES['pdf+xml'], {linked: [original]})
    expect(result).toHaveProperty('status', 'act')
    expect(result).toHaveProperty('original.filled', [])
    expect(result).toHaveProperty(
      'eInvoice.metadata.customFields',
      new Map<number, unknown>([
        [11, 7],
        [12, [100]],
      ])
    )
  })

  test('an XML-only move whose original turns up: link it, move the Amount', () => {
    const alone = doc(200, {
      ...eInvoice,
      customFields: [
        {field: 11, value: 7},
        {field: 10, value: 'EUR1021.00'},
      ],
    })
    const scan = doc(101, {content: 'Facture F-2026-0042'})
    const result = plan(BILL, FILES.xml, {linked: [alone], candidates: [scan]})
    expect(result).toHaveProperty('status', 'act')
    expect(result).toHaveProperty('original.action', 'content match')
    expect(result).toHaveProperty(
      'original.changes.customFields',
      new Map<number, unknown>([
        [11, 7],
        [10, 'EUR1021.00'],
        [12, [200]],
      ])
    )
    expect(result).toHaveProperty('eInvoice', {
      action: 'present',
      document: alone,
      changes: {
        customFields: new Map<number, unknown>([
          [10, null],
          [12, [101]],
        ]),
      },
      filled: ['Amount cleared', 'E-invoice'],
    })
  })

  test('an XML-only move with only its E-invoice: skip', () => {
    const alone = doc(200, {
      ...eInvoice,
      customFields: [
        {field: 11, value: 7},
        {field: 10, value: 'EUR1021.00'},
      ],
    })
    expect(plan(BILL, FILES.xml, {linked: [alone]})).toHaveProperty(
      'status',
      'skip'
    )
  })

  test('two documents claiming the same role are a conflict', () => {
    expect(
      plan(BILL, FILES['pdf+xml'], {
        linked: [original, doc(101, {documentType: 1})],
      })
    ).toEqual({
      status: 'failed',
      problems: [
        {
          kind: 'conflict',
          message:
            'documents 100, 101 are all originals of this move; keep one and clear Odoo ID on the others',
        },
      ],
    })
  })
})
