import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {homedir, tmpdir} from 'node:os'
import nodePath from 'node:path'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {defaultConfigFile, loadConfig, normalizeVat} from '../src/config.ts'
import {CONFIG} from './utils/config.ts'

let dir = ''
let file = ''
beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'odoo-paperless-config-'))
  file = nodePath.join(dir, 'config.yaml')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, {recursive: true, force: true})
})

test('the config lives under XDG_CONFIG_HOME, or ~/.config without it', () => {
  vi.stubEnv('XDG_CONFIG_HOME', '/xdg')
  expect(defaultConfigFile()).toBe('/xdg/odoo-paperless/config.yaml')
  vi.stubEnv('XDG_CONFIG_HOME', undefined)
  expect(defaultConfigFile()).toBe(
    nodePath.join(homedir(), '.config', 'odoo-paperless', 'config.yaml')
  )
})

test('a full config is read, URLs without their trailing slash', async () => {
  await writeFile(file, CONFIG)
  const config = await loadConfig(file)
  expect(config).toEqual({
    odoo: {url: 'https://odoo.example.com'},
    paperless: {url: 'http://paperless.example.org:8000'},
    documentTypes: {
      invoice: 'Invoice',
      creditNote: 'Credit note',
      eInvoice: 'E-invoice',
    },
    customFields: {odooId: 'Odoo ID', amount: 'Amount', eInvoice: 'E-invoice'},
    tags: {company: 'example-co', peppol: 'peppol'},
    storagePaths: {purchase: 'Example - Purchase', sales: 'Example - Sales'},
    correspondents: new Map([
      ['BE0000000097', 'Exemple Fournisseur'],
      ['BE0000000196', 'Client Fictif'],
    ]),
  })
})

test('the correspondents may be empty or left out', async () => {
  const without = CONFIG.slice(0, CONFIG.indexOf('correspondents:'))
  for (const text of [without, `${without}correspondents:\n`]) {
    await writeFile(file, text)
    expect((await loadConfig(file)).correspondents).toEqual(new Map())
  }
})

test('a VAT number is compared without spaces, dots or dashes', () => {
  expect(normalizeVat('be 0000.000-097')).toBe('BE0000000097')
})

test('every problem is reported, each naming the file and the key', async () => {
  await writeFile(
    file,
    `odoo:
  url: ftp://odoo.example.com
paperless: {}
documentTypes:
  invoice: ''
  creditNote: Credit note
  eInvoice: E-invoice
  extra: 1
customFields: 3
tags:
  company: example-co
storagePaths:
correspondents:
  BE0000000097: A
  be 0000 000 097: B
  hello: C
`
  )
  await expect(loadConfig(file)).rejects.toThrow(
    [
      'odoo.url: "ftp://odoo.example.com" is not an http(s) URL',
      'paperless.url: missing',
      'documentTypes.invoice: empty',
      'documentTypes.extra: unknown key',
      'customFields: must be a map',
      'tags.peppol: missing',
      'storagePaths: empty',
      'correspondents.be 0000 000 097: listed twice, as BE0000000097',
      'correspondents.hello: not a VAT number, like BE0123456789',
    ]
      .map((problem) => `${file}: ${problem}`)
      .join('\n')
  )
})

test('a file that is not YAML, or not a map, says where', async () => {
  await writeFile(file, 'odoo:\n  url: [\n')
  await expect(loadConfig(file)).rejects.toThrow(`${file}:3: `)
  await writeFile(file, '- a list\n')
  await expect(loadConfig(file)).rejects.toThrow(
    `${file}: must be a map of settings`
  )
})

test('a missing file says how to fix it', async () => {
  await expect(loadConfig(file)).rejects.toThrow(
    `${file} does not exist; create it (see the odoo-paperless README), or name another with --config`
  )
})
