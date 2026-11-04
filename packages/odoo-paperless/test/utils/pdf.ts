import {inflateSync} from 'node:zlib'

/**
 * The files attached to a PDF, by name, as Typst writes them: a Filespec with
 * its relationship, pointing to an EmbeddedFile stream, Flate-compressed or
 * not. Enough for Typst's output; not a general PDF reader.
 */
export function attachments(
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
    if (!dictionary.includes('/Type/EmbeddedFile')) {
      throw new Error(`object ${id} for ${name} is not an EmbeddedFile`)
    }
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
