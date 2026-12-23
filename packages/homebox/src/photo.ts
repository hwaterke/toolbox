import {execFile} from 'node:child_process'
import {copyFile, mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {promisify} from 'node:util'

const SRGB = '/System/Library/ColorSync/Profiles/sRGB Profile.icc'

/**
 * A photo as WebP, at its own size and without its metadata, so without the
 * place it was taken. Homebox keeps an upload byte for byte, and browsers
 * other than Safari cannot show the HEIC of an iPhone. The colors are
 * converted to sRGB first: without their profile, Display P3 colors would
 * look dull.
 */
export async function toWebp(file: string): Promise<Buffer> {
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'homebox-'))
  try {
    // ImageMagick reads %, [ and : in a file name as syntax.
    const input = nodePath.join(
      dir,
      `in${nodePath.extname(file).replace(/[^.\w]/g, '')}`
    )
    const output = nodePath.join(dir, 'out.webp')
    await copyFile(file, input)
    await promisify(execFile)('magick', [
      `${input}[0]`,
      '-auto-orient',
      '-profile',
      SRGB,
      '-strip',
      '-quality',
      '85',
      output,
    ])
    return await readFile(output)
  } catch (error) {
    // spawn: the program is missing, not the photo.
    const {code, syscall} = error as NodeJS.ErrnoException
    throw new Error(
      code === 'ENOENT' && syscall?.startsWith('spawn') === true
        ? `${file} could not be converted: install ImageMagick`
        : `${file} could not be converted: ${(error as Error).message}`
    )
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
}
