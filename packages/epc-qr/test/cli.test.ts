import {execFile} from 'node:child_process'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {expect, test} from 'vitest'
import {USAGE} from '../src/cli.ts'
import {HELP} from '../src/help.ts'

const execFileAsync = promisify(execFile)
// Never read the real payees file.
const run = (bin: string, args: string[]) =>
  execFileAsync(bin, args, {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: nodePath.join(tmpdir(), 'epc-qr-none'),
    },
  })
const BIN = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'run.ts'
)
const IBAN = ['--name', 'Proximus', '--iban', 'BE68 5390 0754 7034']
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47])

test('no arguments prints the one-line usage and exits 1', async () => {
  await expect(run(BIN, [])).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: `${USAGE}\n`,
  })
})

test('--help and -h print the help to stdout and exit 0', async () => {
  for (const flag of ['--help', '-h']) {
    const {stdout, stderr} = await run(BIN, [flag])
    expect(stdout).toBe(`${HELP}\n`)
    expect(stderr).toBe('')
  }
})

test('draws the QR code, then the summary with check marks', async () => {
  const {stdout} = await run(BIN, [
    ...IBAN,
    '--amount',
    '42,5',
    '--ogm',
    '123456789002',
  ])
  expect(stdout).toContain('█')
  expect(stdout).toContain(
    [
      'Name     Proximus',
      'IBAN     BE68 5390 0754 7034  ✓',
      'Amount   € 42.50',
      'Message  +++123/4567/89002+++  ✓',
      '',
    ].join('\n')
  )
})

test('free text has no check mark, and no amount says so', async () => {
  const {stdout} = await run(BIN, [...IBAN, '--text', 'Invoice March'])
  expect(stdout).toContain('Amount   (type it in the app)\n')
  expect(stdout).toContain('Message  Invoice March\n')
})

test('a check that fails prints why and exits 1, with no QR code', async () => {
  await expect(
    run(BIN, ['--name', 'X', '--iban', 'BE68539007547035'])
  ).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: 'IBAN BE68539007547035: the checksum is wrong\n',
  })
})

test('the flags that go together, and the ones that do not', async () => {
  const cases: [string[], string][] = [
    [['--iban', 'BE68539007547034'], '--name is required'],
    [['--name', 'X'], '--iban is required'],
    [[...IBAN, '--ogm', '123456789002', '--text', 'x'], 'not both'],
    [[...IBAN, '--force'], '--force only goes with --png or --save'],
  ]
  for (const [args, message] of cases) {
    await expect(run(BIN, args)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(message),
    })
  }
})

test('an unknown flag or a stray word is an error', async () => {
  for (const extra of [['--amout', '5'], ['oops']]) {
    await expect(run(BIN, [...IBAN, ...extra])).rejects.toMatchObject({
      code: 1,
    })
  }
})

test('--png saves an image, and replaces a file only with --force', async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'epc-qr-'))
  try {
    const file = nodePath.join(dir, 'qr.png')
    const {stdout} = await run(BIN, [...IBAN, '--png', file])
    expect(stdout).not.toContain('█')
    expect(stdout).toContain(`File     ${file}\n`)
    expect((await readFile(file)).subarray(0, 4)).toEqual(PNG_SIGNATURE)

    await writeFile(file, 'keep')
    await expect(run(BIN, [...IBAN, '--png', file])).rejects.toMatchObject({
      code: 1,
      stderr: `${file} exists; add --force to replace it\n`,
    })
    expect(await readFile(file, 'utf8')).toBe('keep')

    await run(BIN, [...IBAN, '--png', file, '--force'])
    expect((await readFile(file)).subarray(0, 4)).toEqual(PNG_SIGNATURE)
  } finally {
    await rm(dir, {recursive: true})
  }
})
