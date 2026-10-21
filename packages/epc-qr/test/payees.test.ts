import {execFile} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {afterEach, beforeEach, expect, test} from 'vitest'

const run = promisify(execFile)
const BIN = nodePath.join(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'run.ts'
)

let dir: string
let file: string
// Every run reads the default file under a temp XDG_CONFIG_HOME, never the
// real one.
const epcQr = (args: string[]) =>
  run(BIN, args, {env: {...process.env, XDG_CONFIG_HOME: dir}})

beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'epc-qr-'))
  file = nodePath.join(dir, 'epc-qr', 'payees.yaml')
})

afterEach(async () => {
  await rm(dir, {recursive: true})
})

async function writePayees(yaml: string) {
  await mkdir(nodePath.dirname(file), {recursive: true})
  await writeFile(file, yaml)
}

test('--save writes every checked value, readable, to the default file', async () => {
  const {stdout} = await epcQr([
    '--name',
    'Crèche',
    '--iban',
    'be68539007547034',
    '--amount',
    '42,5',
    '--ogm',
    '123456789002',
    '--save',
    'creche',
  ])
  expect(stdout).toContain('Saved as creche\n')
  expect(await readFile(file, 'utf8')).toBe(
    [
      'creche:',
      '  name: Crèche',
      '  iban: BE68 5390 0754 7034',
      '  amount: "42.50"',
      '  ogm: +++123/4567/89002+++',
      '',
    ].join('\n')
  )
})

test('a payee fills every value, and a flag replaces one', async () => {
  await writePayees(
    'proximus:\n  name: Proximus\n  iban: BE68539007547034\n  amount: 42.5\n  text: Monthly\n'
  )
  const saved = await epcQr(['proximus'])
  expect(saved.stdout).toContain('Name     Proximus\n')
  expect(saved.stdout).toContain('Amount   € 42.50\n')
  expect(saved.stdout).toContain('Message  Monthly\n')

  const changed = await epcQr(['proximus', '--amount', '10'])
  expect(changed.stdout).toContain('Amount   € 10.00\n')
  expect(changed.stdout).toContain('Message  Monthly\n')
})

test('--ogm replaces a saved text, and --text a saved ogm', async () => {
  await writePayees(
    [
      'a:',
      '  name: A',
      '  iban: BE68539007547034',
      '  text: Monthly',
      'b:',
      '  name: B',
      '  iban: BE68539007547034',
      '  ogm: "123456789002"',
      '',
    ].join('\n')
  )
  const a = await epcQr(['a', '--ogm', '000000009797'])
  expect(a.stdout).toContain('Message  +++000/0000/09797+++  ✓\n')
  const b = await epcQr(['b', '--text', 'Hello'])
  expect(b.stdout).toContain('Message  Hello\n')
})

test('saved values are checked like flags', async () => {
  await writePayees('bad:\n  name: Bad\n  iban: BE68539007547035\n')
  await expect(epcQr(['bad'])).rejects.toMatchObject({
    code: 1,
    stdout: '',
    stderr: 'IBAN BE68539007547035: the checksum is wrong\n',
  })
})

test('--save keeps other payees and comments, and replaces only with --force', async () => {
  await writePayees('# my payees\nother:\n  name: Other\n')
  const args = ['--name', 'P', '--iban', 'BE68539007547034', '--save', 'p']
  await epcQr(args)
  await expect(epcQr(args)).rejects.toMatchObject({
    code: 1,
    stderr: 'payee p exists; add --force to replace it\n',
  })
  await epcQr(['--name', 'Q', ...args.slice(2), '--force'])
  const yaml = await readFile(file, 'utf8')
  expect(yaml).toContain('# my payees\nother:\n  name: Other\n')
  expect(yaml).toContain('p:\n  name: Q\n')
})

test('a check that fails saves nothing', async () => {
  await expect(
    epcQr(['--name', 'P', '--iban', 'BE68539007547035', '--save', 'p'])
  ).rejects.toMatchObject({code: 1})
  await expect(readFile(file)).rejects.toMatchObject({code: 'ENOENT'})
})

test('--list prints each key and name; --payees reads another file', async () => {
  const other = nodePath.join(dir, 'other.yaml')
  await writeFile(other, 'x:\n  name: X\ny:\n  iban: BE68539007547034\n')
  const {stdout} = await epcQr(['--list', '--payees', other])
  expect(stdout).toBe('x  X\ny  \n')
  expect((await epcQr(['--list'])).stdout).toBe('')
})

test('the errors a payees file can raise', async () => {
  const cases: [string, string[], string][] = [
    ['', ['nope'], 'no payee nope in'],
    ['a:\n  colour: red\n', ['a'], 'a: unknown field colour'],
    [
      'a:\n  ogm: "123456789002"\n  text: x\n',
      ['a'],
      'a: has ogm and text; keep one',
    ],
    ['- a\n', ['--list'], 'must map keys to payees'],
  ]
  for (const [yaml, args, message] of cases) {
    await writePayees(yaml)
    await expect(epcQr(args)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(message),
    })
  }
})

test('a payee key must be simple, and only one is allowed', async () => {
  await expect(
    epcQr(['--name', 'P', '--iban', 'BE68539007547034', '--save', 'My Bank'])
  ).rejects.toMatchObject({stderr: expect.stringContaining('lower case')})
  await expect(epcQr(['a', 'b'])).rejects.toMatchObject({
    stderr: 'one payee at most, not a b\n',
  })
})
