import type {Attachment, Move, Odoo} from './odoo.ts'
import {embeddedPdfs} from './ubl.ts'

/** Which files a move has, as in the table of the plan. */
export type FileClass = 'pdf+xml' | 'xml' | 'pdf' | 'none'

export interface MoveFile {
  name: string
  bytes: Buffer
}

export interface MoveFiles {
  class: FileClass
  /**
   * The original PDF, byte for byte: Odoo's stored file, or for a bill with
   * no main attachment, the first PDF embedded in its UBL.
   */
  original?: MoveFile & {from: 'odoo' | 'ubl'}
  ubl?: MoveFile
  /** The names of the other PDFs on the move, which are not uploaded. */
  otherPdfs: string[]
}

const isPdf = (attachment: Attachment) =>
  attachment.mimetype === 'application/pdf'
const isXml = (attachment: Attachment) =>
  attachment.mimetype === 'application/xml' ||
  attachment.mimetype === 'text/xml'

/**
 * Finds a move's original PDF, its UBL and its other PDFs, and reads the
 * bytes of the first two. Throws when the move's files cannot be told apart.
 */
export async function moveFiles(
  odoo: Pick<Odoo, 'attachments' | 'attachmentBytes'>,
  move: Move
): Promise<MoveFiles> {
  const ids = [
    ...new Set(
      [
        move.invoicePdfId,
        move.mainAttachmentId,
        move.ublId,
        ...move.attachmentIds,
      ].filter((id) => id !== undefined)
    ),
  ]
  const byId = new Map(
    (await odoo.attachments(ids)).map((attachment) => [
      attachment.id,
      attachment,
    ])
  )
  const get = (id: number | undefined) =>
    id === undefined ? undefined : byId.get(id)
  const plain = move.attachmentIds.flatMap((id) => get(id) ?? [])
  const isBill = move.type === 'in_invoice' || move.type === 'in_refund'

  // Customer invoices: the stored report, never a plain copy (T3), never the
  // PDF inside Odoo's own UBL (T4). Bills: the main attachment.
  const stored = get(isBill ? move.mainAttachmentId : move.invoicePdfId)
  const pdf = stored !== undefined && isPdf(stored) ? stored : undefined
  const xml = get(move.ublId) ?? (isBill ? legacyUbl(move, plain) : undefined)

  const read = async (attachment: Attachment): Promise<MoveFile> => ({
    name: attachment.name,
    bytes: await odoo.attachmentBytes(attachment.id),
  })
  const ubl = xml === undefined ? undefined : await read(xml)
  let original: MoveFiles['original']
  const extra: string[] = []
  if (pdf !== undefined) {
    original = {...(await read(pdf)), from: 'odoo'}
  } else if (isBill && ubl !== undefined) {
    // The PDF Odoo would have extracted; any further one is an annex.
    const [first, ...rest] = embeddedPdfs(ubl.bytes.toString('utf8'))
    if (first !== undefined) {
      original = {
        name: first.filename ?? `${move.name}.pdf`,
        bytes: first.bytes,
        from: 'ubl',
      }
    }
    extra.push(
      ...rest.map((embedded, index) =>
        embedded.filename === undefined
          ? `${ubl.name} (embedded PDF ${index + 2})`
          : `${embedded.filename} (in ${ubl.name})`
      )
    )
  }

  const otherPdfs = [
    ...[...byId.values()]
      .filter((attachment) => isPdf(attachment) && attachment !== pdf)
      .map((attachment) => attachment.name),
    ...extra,
  ]
  return {
    class: classOf(original !== undefined, ubl !== undefined),
    ...(original === undefined ? {} : {original}),
    ...(ubl === undefined ? {} : {ubl}),
    otherPdfs,
  }
}

/**
 * The UBL of an older bill, kept as a plain XML attachment (T2).
 */
function legacyUbl(move: Move, plain: Attachment[]): Attachment | undefined {
  const xmls = plain.filter(isXml)
  if (xmls.length > 1) {
    throw new Error(
      `${move.name} has ${xmls.length} XML attachments (${xmls.map((xml) => xml.name).join(', ')}) and no UBL file; keep only the e-invoice in Odoo`
    )
  }
  return xmls[0]
}

function classOf(pdf: boolean, xml: boolean): FileClass {
  if (pdf) return xml ? 'pdf+xml' : 'pdf'
  return xml ? 'xml' : 'none'
}
