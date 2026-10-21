import {writeFile} from 'node:fs/promises'
import {parseArgs} from 'node:util'
import QRCode from 'qrcode'
import {epcPayload, type Transfer} from './epc.ts'
import {HELP} from './help.ts'
import {defaultPayeesFile, loadPayees, savePayee, type Payee} from './payees.ts'
import {
  formatAmount,
  formatIban,
  parseAmount,
  parseBic,
  parseIban,
  parseOgm,
  parseText,
} from './validate.ts'

export const USAGE =
  'usage: epc-qr [payee] --name n --iban i [options], or epc-qr --help'

const CHECK = '✓'

/** Runs one invocation and returns its exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 0) {
    process.stderr.write(`${USAGE}\n`)
    return 1
  }
  try {
    const {values, positionals} = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        name: {type: 'string'},
        iban: {type: 'string'},
        amount: {type: 'string'},
        bic: {type: 'string'},
        ogm: {type: 'string'},
        text: {type: 'string'},
        png: {type: 'string'},
        save: {type: 'string'},
        force: {type: 'boolean'},
        list: {type: 'boolean'},
        payees: {type: 'string'},
        help: {type: 'boolean', short: 'h'},
      },
    })
    if (values.help === true) {
      process.stdout.write(`${HELP}\n`)
      return 0
    }
    const file = values.payees ?? defaultPayeesFile()
    const payees = await loadPayees(file)
    if (values.list === true) {
      for (const [key, payee] of payees) {
        process.stdout.write(`${[key, payee.name ?? ''].join('  ')}\n`)
      }
      return 0
    }
    if (positionals.length > 1) {
      throw new Error(`one payee at most, not ${positionals.join(' ')}`)
    }
    const [key] = positionals
    let saved: Payee = {}
    if (key !== undefined) {
      const payee = payees.get(key)
      if (payee === undefined) {
        throw new Error(`no payee ${key} in ${file}; epc-qr --list shows them`)
      }
      saved = payee
    }
    if (values.ogm !== undefined && values.text !== undefined) {
      throw new Error('use --ogm or --text, not both')
    }
    if (
      values.force === true &&
      values.png === undefined &&
      values.save === undefined
    ) {
      throw new Error('--force only goes with --png or --save')
    }

    // A flag replaces the saved value. --ogm and --text fill one field, so
    // either flag replaces both saved ones.
    const flagMessage = values.ogm !== undefined || values.text !== undefined
    const input: Payee = {
      ...saved,
      ...defined({
        name: values.name,
        iban: values.iban,
        bic: values.bic,
        amount: values.amount,
      }),
      ...(flagMessage ? defined({ogm: values.ogm, text: values.text}) : {}),
    }
    if (flagMessage && values.ogm === undefined) delete input.ogm
    if (flagMessage && values.text === undefined) delete input.text

    if (input.name === undefined) throw new Error('--name is required')
    if (input.iban === undefined) throw new Error('--iban is required')
    const ogm = input.ogm === undefined ? undefined : parseOgm(input.ogm)
    const transfer: Transfer = {
      name: parseText('name', input.name, 70),
      iban: parseIban(input.iban),
      bic: input.bic === undefined ? undefined : parseBic(input.bic),
      cents: input.amount === undefined ? undefined : parseAmount(input.amount),
      text:
        ogm ??
        (input.text === undefined
          ? undefined
          : parseText('text', input.text, 140)),
    }
    const payload = epcPayload(transfer)

    // EPC069-12 asks for error correction level M.
    const options = {errorCorrectionLevel: 'M'} as const
    if (values.png !== undefined) {
      // `wx` fails when the file exists, without a gap between check and write.
      await writeFile(values.png, await QRCode.toBuffer(payload, options), {
        flag: values.force === true ? 'w' : 'wx',
      }).catch((error: NodeJS.ErrnoException) => {
        throw error.code === 'EEXIST'
          ? new Error(`${values.png} exists; add --force to replace it`)
          : error
      })
    }
    // After the file and before the terminal: a payee that cannot be saved
    // stops the run before a QR code is drawn.
    if (values.save !== undefined) {
      await savePayee(
        file,
        values.save,
        toSaved(transfer, ogm !== undefined),
        values.force === true
      )
    }
    if (values.png === undefined) {
      process.stdout.write(
        await QRCode.toString(payload, {
          ...options,
          type: 'terminal',
          small: true,
        })
      )
    }
    process.stdout.write(
      `${summary(transfer, ogm !== undefined, values.png, values.save).join('\n')}\n`
    )
    return 0
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    return 1
  }
}

/** The checked values, written the way a person reads them. */
function toSaved(transfer: Transfer, isOgm: boolean): Payee {
  return defined({
    name: transfer.name,
    iban: formatIban(transfer.iban),
    bic: transfer.bic,
    amount:
      transfer.cents === undefined ? undefined : formatAmount(transfer.cents),
    ogm: isOgm ? transfer.text : undefined,
    text: isOgm ? undefined : transfer.text,
  })
}

/** One line per field, with a check mark on each value that was verified. */
function summary(
  transfer: Transfer,
  isOgm: boolean,
  png: string | undefined,
  savedAs: string | undefined
): string[] {
  const rows: [string, string][] = [
    ['Name', transfer.name],
    ['IBAN', `${formatIban(transfer.iban)}  ${CHECK}`],
  ]
  if (transfer.bic !== undefined) {
    rows.push(['BIC', `${transfer.bic}  ${CHECK}`])
  }
  rows.push([
    'Amount',
    transfer.cents === undefined
      ? '(type it in the app)'
      : `€ ${formatAmount(transfer.cents)}`,
  ])
  if (transfer.text !== undefined) {
    rows.push(['Message', isOgm ? `${transfer.text}  ${CHECK}` : transfer.text])
  }
  if (png !== undefined) rows.push(['File', png])
  if (savedAs !== undefined) rows.push(['Saved as', savedAs])
  return rows.map(([label, value]) => `${label.padEnd(9)}${value}`)
}

/** The same fields, without the undefined ones. */
function defined(fields: Payee): Payee {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined)
  )
}
