import {readFile, writeFile} from 'node:fs/promises'
import nodePath from 'node:path'
import {renderEInvoice} from './e-invoice.ts'
import {parseUbl} from './ubl.ts'

/**
 * `odoo-paperless render`: writes the `E-invoice` PDF of a local UBL file and
 * returns its path. Without `output`, the PDF goes next to the input.
 */
export async function render(
  input: string,
  output: string | undefined,
  force: boolean
): Promise<string> {
  const target = output ?? defaultOutput(input)
  if (nodePath.resolve(target) === nodePath.resolve(input)) {
    throw new Error(
      `${input} would be replaced by its own PDF; name another with -o`
    )
  }
  const xml = await readFile(input).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'ENOENT' ? new Error(`${input}: no such file`) : error
  })
  let ubl
  try {
    ubl = parseUbl(xml.toString('utf8'))
  } catch (error) {
    throw new Error(`${input}: ${(error as Error).message}`)
  }
  const pdf = await renderEInvoice(ubl, xml, nodePath.basename(input))
  // `wx` fails when the file exists, without a gap between check and write.
  await writeFile(target, pdf, {flag: force ? 'w' : 'wx'}).catch(
    (error: NodeJS.ErrnoException) => {
      throw error.code === 'EEXIST'
        ? new Error(`${target} exists; add --force to replace it`)
        : error
    }
  )
  return target
}

/** `bill.xml` → `bill.pdf`, in the same directory. */
function defaultOutput(input: string): string {
  const {dir, name, ext} = nodePath.parse(input)
  return nodePath.join(
    dir,
    `${ext.toLowerCase() === '.xml' ? name : `${name}${ext}`}.pdf`
  )
}
