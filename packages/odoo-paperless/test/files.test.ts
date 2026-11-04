import {readFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {expect, test} from 'vitest'
import {moveFiles} from '../src/files.ts'
import type {Attachment, Move} from '../src/odoo.ts'

// Synthetic moves and attachments (T10).
const DIR = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  'fixtures'
)
const fixture = (name: string) => readFile(nodePath.join(DIR, name))

type Stored = Attachment & {bytes: Buffer}

/** An Odoo that holds `stored`, and counts the bytes it hands out. */
function odooWith(stored: Stored[]) {
  const byId = new Map(stored.map((attachment) => [attachment.id, attachment]))
  const downloads: number[] = []
  return {
    downloads,
    odoo: {
      async attachments(ids: readonly number[]) {
        return ids.map((id) => {
          const {bytes: _, ...attachment} = byId.get(id)!
          return attachment
        })
      },
      async attachmentBytes(id: number) {
        downloads.push(id)
        return byId.get(id)!.bytes
      },
    },
  }
}

function move(fields: Partial<Move>): Move {
  return {
    id: 1,
    type: 'in_invoice',
    name: 'BILL/2026/03/0001',
    ref: 'F-2026-0042',
    date: '2026-03-02',
    partner: {id: 11, name: 'Exemple Fournisseur SRL', vat: 'BE0000000097'},
    currency: 'EUR',
    amountTotal: 1021,
    invoicePdfId: undefined,
    mainAttachmentId: undefined,
    ublId: undefined,
    attachmentIds: [],
    ...fields,
  }
}

const pdf = (id: number, name: string): Stored => ({
  id,
  name,
  mimetype: 'application/pdf',
  bytes: Buffer.from(`%PDF-1.7 ${name}`),
})
const xml = async (
  id: number,
  name: string,
  fixtureName = 'invoice-minimal.xml',
  mimetype = 'application/xml'
): Promise<Stored> => ({id, name, mimetype, bytes: await fixture(fixtureName)})

test('a customer invoice: the stored report and the UBL, plain copies aside (T3)', async () => {
  const report = pdf(41, 'INV_2026_00001.pdf')
  const ubl = await xml(42, 'INV_2026_00001_ubl_bis3.xml')
  const {odoo, downloads} = odooWith([
    report,
    ubl,
    pdf(43, 'INV_2026_00001 copy.pdf'),
    await xml(44, 'INV_2026_00001 copy.xml'),
  ])
  const files = await moveFiles(
    odoo,
    move({
      type: 'out_invoice',
      invoicePdfId: 41,
      ublId: 42,
      attachmentIds: [43, 44],
    })
  )
  expect(files).toEqual({
    class: 'pdf+xml',
    original: {name: report.name, bytes: report.bytes, from: 'odoo'},
    ubl: {name: ubl.name, bytes: ubl.bytes},
    otherPdfs: ['INV_2026_00001 copy.pdf'],
  })
  expect(downloads).toEqual([42, 41])
})

test('a customer invoice never takes the PDF inside its own UBL (T4)', async () => {
  const {odoo} = odooWith([
    await xml(42, 'INV_ubl_bis3.xml', 'invoice-embedded-pdf.xml'),
  ])
  const files = await moveFiles(odoo, move({type: 'out_refund', ublId: 42}))
  expect(files.class).toBe('xml')
  expect(files.original).toBeUndefined()
  expect(files.otherPdfs).toEqual([])
})

test('a bill: the main attachment and the UBL file', async () => {
  const main = pdf(31, 'F-2026-0042.pdf')
  const {odoo} = odooWith([main, await xml(32, 'F-2026-0042.xml')])
  const files = await moveFiles(
    odoo,
    move({mainAttachmentId: 31, ublId: 32, attachmentIds: [31]})
  )
  expect(files.class).toBe('pdf+xml')
  expect(files.original).toEqual({...pdfFile(main), from: 'odoo'})
  expect(files.ubl?.name).toBe('F-2026-0042.xml')
  expect(files.otherPdfs).toEqual([])
})

test('an older bill: the UBL is its plain XML attachment (T2)', async () => {
  const {odoo} = odooWith([
    pdf(31, 'F-2025-0007.pdf'),
    await xml(32, 'F-2025-0007.xml', 'invoice-minimal.xml', 'text/xml'),
    pdf(33, 'conditions.pdf'),
  ])
  const files = await moveFiles(
    odoo,
    move({type: 'in_refund', mainAttachmentId: 31, attachmentIds: [31, 32, 33]})
  )
  expect(files.class).toBe('pdf+xml')
  expect(files.ubl?.name).toBe('F-2025-0007.xml')
  expect(files.otherPdfs).toEqual(['conditions.pdf'])
})

test('two plain XML attachments and no UBL file is an error, not a guess', async () => {
  const {odoo} = odooWith([await xml(32, 'a.xml'), await xml(33, 'b.xml')])
  await expect(
    moveFiles(odoo, move({attachmentIds: [32, 33]}))
  ).rejects.toThrow(
    'BILL/2026/03/0001 has 2 XML attachments (a.xml, b.xml) and no UBL file; keep only the e-invoice in Odoo'
  )
})

test('a bill with a UBL but no main attachment: the PDF embedded in it', async () => {
  const {odoo} = odooWith([
    await xml(32, 'INV-2026-0003.xml', 'invoice-embedded-pdf.xml'),
  ])
  const files = await moveFiles(odoo, move({ublId: 32}))
  expect(files.class).toBe('pdf+xml')
  expect(files.original).toEqual({
    name: 'INV-2026-0003.pdf',
    bytes: await fixture('invoice-embedded-pdf.pdf'),
    from: 'ubl',
  })
})

test('a further PDF embedded in the UBL is named, not taken', async () => {
  const text = (await fixture('invoice-embedded-pdf.xml')).toString('utf8')
  const start = text.indexOf('  <cac:AdditionalDocumentReference>')
  const end =
    text.indexOf('</cac:AdditionalDocumentReference>') +
    '</cac:AdditionalDocumentReference>\n'.length
  const ref = text.slice(start, end)
  const annexes =
    ref.replace('INV-2026-0003.pdf', 'annexe.pdf') +
    ref.replace(' filename="INV-2026-0003.pdf"', '')
  const stored = await xml(32, 'INV-2026-0003.xml')
  stored.bytes = Buffer.from(text.slice(0, end) + annexes + text.slice(end))
  const files = await moveFiles(odooWith([stored]).odoo, move({ublId: 32}))
  expect(files.original?.name).toBe('INV-2026-0003.pdf')
  expect(files.otherPdfs).toEqual([
    'annexe.pdf (in INV-2026-0003.xml)',
    'INV-2026-0003.xml (embedded PDF 3)',
  ])
})

test('a bill with only XML, embedding no PDF', async () => {
  const {odoo} = odooWith([await xml(32, 'F-2026-0050.xml')])
  const files = await moveFiles(odoo, move({ublId: 32}))
  expect(files).toEqual({
    class: 'xml',
    ubl: {name: 'F-2026-0050.xml', bytes: await fixture('invoice-minimal.xml')},
    otherPdfs: [],
  })
})

test('a move with a PDF only', async () => {
  const main = pdf(31, 'F-2026-0051.pdf')
  const {odoo} = odooWith([main])
  const files = await moveFiles(odoo, move({mainAttachmentId: 31}))
  expect(files).toEqual({
    class: 'pdf',
    original: {...pdfFile(main), from: 'odoo'},
    otherPdfs: [],
  })
})

test('a move with no file, or a main attachment that is not a PDF', async () => {
  const {odoo, downloads} = odooWith([
    {id: 31, name: 'scan.png', mimetype: 'image/png', bytes: Buffer.from('')},
  ])
  for (const fields of [{}, {mainAttachmentId: 31, attachmentIds: [31]}]) {
    expect(await moveFiles(odoo, move(fields))).toEqual({
      class: 'none',
      otherPdfs: [],
    })
  }
  expect(downloads).toEqual([])
})

function pdfFile({name, bytes}: Stored) {
  return {name, bytes}
}
