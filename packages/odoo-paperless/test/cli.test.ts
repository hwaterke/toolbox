import {execFile} from 'node:child_process'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {expect, test} from 'vitest'
import {USAGE} from '../src/cli.ts'
import {COMMAND_HELP, OVERVIEW} from '../src/help.ts'

const run = promisify(execFile)
const BIN = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'run.ts'
)

test('no arguments prints the one-line usage and exits 1', async () => {
  await expect(run(BIN, [])).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: `${USAGE}\n`,
  })
})

test('an unknown command prints the usage and exits 1', async () => {
  await expect(run(BIN, ['push'])).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: `${USAGE}\n`,
  })
})

test('--help, -h and help print the overview to stdout and exit 0', async () => {
  for (const args of [['--help'], ['-h'], ['help']]) {
    const {stdout, stderr} = await run(BIN, args)
    expect(stdout).toBe(`${OVERVIEW}\n`)
    expect(stderr).toBe('')
  }
})

test('every command has help, through --help, -h or help', async () => {
  for (const command of ['sync', 'render']) {
    const expected = `${COMMAND_HELP[command]}\n`
    expect(expected).toMatch(new RegExp(`^usage: odoo-paperless ${command}\\b`))
    expect((await run(BIN, [command, '--help'])).stdout).toBe(expected)
    expect((await run(BIN, [command, 'x', '-h'])).stdout).toBe(expected)
    expect((await run(BIN, ['help', command])).stdout).toBe(expected)
  }
})
