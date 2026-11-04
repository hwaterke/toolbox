import {chmod, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import nodePath from 'node:path'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {defaultConfigFile} from '../src/config.ts'
import {loadSecrets} from '../src/secrets.ts'

// Synthetic values (T10).
const ENV = 'ODOO_API_KEY=odoo-from-file\nPAPERLESS_TOKEN=paperless-from-file\n'

let xdg = ''
let configFile = ''
let envFile = ''
const warnings: string[] = []
const warn = (message: string) => warnings.push(message)

beforeEach(async () => {
  xdg = await mkdtemp(nodePath.join(tmpdir(), 'odoo-paperless-secrets-'))
  vi.stubEnv('XDG_CONFIG_HOME', xdg)
  // Unset, and restored after each test, as loadEnvFile writes process.env.
  vi.stubEnv('ODOO_API_KEY', undefined)
  vi.stubEnv('PAPERLESS_TOKEN', undefined)
  configFile = defaultConfigFile()
  envFile = nodePath.join(xdg, 'odoo-paperless', '.env')
  await mkdir(nodePath.dirname(configFile))
  warnings.length = 0
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(xdg, {recursive: true, force: true})
})

test('the secrets come from the .env next to the config', async () => {
  await writeFile(envFile, ENV, {mode: 0o600})
  expect(await loadSecrets(configFile, warn)).toEqual({
    odooApiKey: 'odoo-from-file',
    paperlessToken: 'paperless-from-file',
  })
  expect(warnings).toEqual([])
})

test('a variable in the environment wins over the file', async () => {
  await writeFile(envFile, ENV, {mode: 0o600})
  vi.stubEnv('PAPERLESS_TOKEN', 'paperless-from-env')
  expect(await loadSecrets(configFile, warn)).toEqual({
    odooApiKey: 'odoo-from-file',
    paperlessToken: 'paperless-from-env',
  })
})

test('an empty variable in the environment is filled from the file', async () => {
  await writeFile(envFile, ENV, {mode: 0o600})
  vi.stubEnv('ODOO_API_KEY', '')
  expect(await loadSecrets(configFile, warn)).toMatchObject({
    odooApiKey: 'odoo-from-file',
  })
})

test('the file may be absent when the environment has both', async () => {
  vi.stubEnv('ODOO_API_KEY', 'odoo-from-env')
  vi.stubEnv('PAPERLESS_TOKEN', 'paperless-from-env')
  expect(await loadSecrets(configFile, warn)).toEqual({
    odooApiKey: 'odoo-from-env',
    paperlessToken: 'paperless-from-env',
  })
})

test('the .env is the one beside the config that --config names', async () => {
  const other = nodePath.join(xdg, 'elsewhere')
  await mkdir(other)
  await writeFile(nodePath.join(other, '.env'), ENV, {mode: 0o600})
  expect(
    await loadSecrets(nodePath.join(other, 'config.yaml'), warn)
  ).toMatchObject({odooApiKey: 'odoo-from-file'})
})

test('a file group or others can read is used, with a warning', async () => {
  for (const mode of [0o640, 0o604]) {
    await writeFile(envFile, ENV)
    await chmod(envFile, mode)
    warnings.length = 0
    expect(await loadSecrets(configFile, warn)).toMatchObject({
      odooApiKey: 'odoo-from-file',
    })
    expect(warnings).toEqual([
      `warning: ${envFile} can be read by group or others; run chmod 600 ${envFile}`,
    ])
  }
})

test('a missing key names the file to add it to', async () => {
  await writeFile(envFile, 'ODOO_API_KEY=odoo-from-file\n', {mode: 0o600})
  await expect(loadSecrets(configFile, warn)).rejects.toThrow(
    `PAPERLESS_TOKEN is not set; add PAPERLESS_TOKEN=… to ${envFile}`
  )
})

test('with no file and no environment, both keys are named', async () => {
  await expect(loadSecrets(configFile, warn)).rejects.toThrow(
    `ODOO_API_KEY and PAPERLESS_TOKEN are not set; add ODOO_API_KEY=… and PAPERLESS_TOKEN=… to ${envFile}`
  )
})

test('an empty value counts as missing', async () => {
  await writeFile(envFile, 'ODOO_API_KEY=\nPAPERLESS_TOKEN=x\n', {mode: 0o600})
  await expect(loadSecrets(configFile, warn)).rejects.toThrow(
    `ODOO_API_KEY is not set; add ODOO_API_KEY=… to ${envFile}`
  )
})
