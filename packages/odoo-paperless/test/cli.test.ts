import {execFile} from 'node:child_process'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {afterEach, beforeEach, expect, test} from 'vitest'
import {USAGE} from '../src/cli.ts'
import {COMMAND_HELP, OVERVIEW} from '../src/help.ts'
import {CONFIG} from './utils/config.ts'
import {attachments} from './utils/pdf.ts'

const run = promisify(execFile)
const BIN = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'run.ts'
)
const FIXTURES = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  'fixtures'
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

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'odoo-paperless-cli-'))
})
afterEach(async () => {
  await rm(dir, {recursive: true, force: true})
})

test.each([
  'invoice-two-rates.xml',
  'credit-note.xml',
  'invoice-embedded-pdf.xml',
  'invoice-minimal.xml',
])('render %s writes a PDF with the XML attached as it was', async (name) => {
  const output = nodePath.join(dir, 'out.pdf')
  const {stdout, stderr} = await run(BIN, [
    'render',
    nodePath.join(FIXTURES, name),
    '-o',
    output,
  ])
  expect(stdout).toBe(`${output}\n`)
  expect(stderr).toBe('')
  const pdf = await readFile(output)
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
  const attached = attachments(pdf).get(name)
  expect(
    attached?.bytes.equals(await readFile(nodePath.join(FIXTURES, name)))
  ).toBe(true)
})

test('render writes next to the input, and replaces only with --force', async () => {
  const input = nodePath.join(dir, 'bill.xml')
  const output = nodePath.join(dir, 'bill.pdf')
  await copyFile(nodePath.join(FIXTURES, 'invoice-minimal.xml'), input)
  expect((await run(BIN, ['render', input])).stdout).toBe(`${output}\n`)
  expect((await readFile(output)).subarray(0, 5).toString()).toBe('%PDF-')

  await writeFile(output, 'keep')
  await expect(run(BIN, ['render', input])).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: `${output} exists; add --force to replace it\n`,
  })
  expect(await readFile(output, 'utf8')).toBe('keep')

  await run(BIN, ['render', input, '--force'])
  expect((await readFile(output)).subarray(0, 5).toString()).toBe('%PDF-')
})

test('render says what is wrong with its input, and writes nothing', async () => {
  const notUbl = nodePath.join(dir, 'note.xml')
  await writeFile(notUbl, '<note/>')
  const cases: [string[], string][] = [
    [
      ['render'],
      'usage: odoo-paperless render <invoice.xml> [-o out.pdf] [--force]',
    ],
    [['render', 'a.xml', 'b.xml'], 'usage: odoo-paperless render'],
    [
      ['render', nodePath.join(dir, 'none.xml')],
      `${nodePath.join(dir, 'none.xml')}: no such file`,
    ],
    [
      ['render', notUbl],
      `${notUbl}: not a UBL invoice or credit note: the root element is note in no namespace`,
    ],
    [
      ['render', notUbl, '-o', notUbl],
      `${notUbl} would be replaced by its own PDF; name another with -o`,
    ],
    [['render', notUbl, '--outptu', 'x.pdf'], "Unknown option '--outptu'"],
  ]
  for (const [args, message] of cases) {
    await expect(run(BIN, args), args.join(' ')).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining(message),
    })
  }
  await expect(readFile(nodePath.join(dir, 'note.pdf'))).rejects.toThrow(
    'ENOENT'
  )
})

test('render without typst on PATH says how to get it', async () => {
  // A PATH with node on it and nothing else.
  const bin = nodePath.join(dir, 'bin')
  await mkdir(bin)
  await symlink(process.execPath, nodePath.join(bin, 'node'))
  const input = nodePath.join(FIXTURES, 'invoice-minimal.xml')
  await expect(
    run(BIN, ['render', input, '-o', nodePath.join(dir, 'out.pdf')], {
      env: {...process.env, PATH: bin},
    })
  ).rejects.toMatchObject({
    code: 1,
    stderr:
      'typst is not on PATH; install Typst 0.15 (brew install typst) and run again\n',
  })
})

test('sync reads the config under XDG_CONFIG_HOME, or the one --config names', async () => {
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: dir,
    ODOO_API_KEY: '',
    PAPERLESS_TOKEN: '',
  }
  const standard = nodePath.join(dir, 'odoo-paperless', 'config.yaml')
  await expect(run(BIN, ['sync'], {env})).rejects.toMatchObject({
    code: 1,
    stderr: `${standard} does not exist; create it (see the odoo-paperless README), or name another with --config\n`,
  })

  const named = nodePath.join(dir, 'other.yaml')
  await writeFile(named, CONFIG.replace('  sales: Example - Sales\n', ''))
  await expect(
    run(BIN, ['sync', '--config', named], {env})
  ).rejects.toMatchObject({
    code: 1,
    stderr: `${named}: storagePaths.sales: missing\n`,
  })

  // A good config with its .env gets as far as sync itself.
  await writeFile(named, CONFIG)
  const envFile = nodePath.join(dir, '.env')
  await expect(
    run(BIN, ['sync', '--config', named], {env})
  ).rejects.toMatchObject({
    code: 1,
    stderr: `ODOO_API_KEY and PAPERLESS_TOKEN are not set; add ODOO_API_KEY=… and PAPERLESS_TOKEN=… to ${envFile}\n`,
  })
  await writeFile(envFile, 'ODOO_API_KEY=a\nPAPERLESS_TOKEN=b\n', {
    mode: 0o600,
  })
  // Port 2 on this machine: nothing answers, and nothing leaves it.
  const local = 'http://127.0.0.1:2'
  await writeFile(
    named,
    CONFIG.replace('http://paperless.example.org:8000', local)
  )
  await expect(
    run(BIN, ['sync', '--config', named], {env})
  ).rejects.toMatchObject({
    code: 1,
    stderr: `paperless cannot be reached at ${local} (ECONNREFUSED); check paperless.url in the config, and the network\n`,
  })
})
