# epc-qr

A CLI that turns a SEPA transfer into an EPC QR code (also called SEPA QR or
GiroCode). Scan it with a bank app instead of typing the IBAN, the amount and
the message by hand.

Not published. See the [root README](../../README.md) for the symlink that puts
`epc-qr` on your PATH. It runs from source on Node 24, with no build step.

## Usage

```sh
epc-qr --name "Proximus" --iban "BE68 5390 0754 7034" --amount 42,50 \
  --ogm "+++123/4567/89002+++"
```

It draws the QR code in the terminal, then prints what the code holds:

```
Name     Proximus
IBAN     BE68 5390 0754 7034  ✓
Amount   € 42.50
Message  +++123/4567/89002+++  ✓
```

A check mark means the value passed its checksum. When a check fails, the tool
prints why and draws nothing.

| Flag           | Required | Rule                                                            |
| -------------- | -------- | --------------------------------------------------------------- |
| `--name`       | yes¹     | at most 70 characters                                           |
| `--iban`       | yes¹     | spaces and lower case allowed; SEPA country, length, checksum   |
| `--amount`     | no       | `42.50` or `42,50`, from 0.01 to 999999999.99                   |
| `--bic`        | no       | 8 or 11 characters; only the format is checked                  |
| `--ogm`        | no       | Belgian structured message; checksum checked; not with `--text` |
| `--text`       | no       | free text, at most 140 characters                               |
| `--png <file>` | no       | save an image instead of drawing; keeps an existing file        |
| `--force`      | no       | let `--png` replace a file and `--save` replace a payee         |

¹ Or saved in the payee.

## Saved payees

A payee is a key with saved defaults for any value: name, IBAN, BIC, amount,
structured message or text. They live in `~/.config/epc-qr/payees.yaml`
(`$XDG_CONFIG_HOME` is respected), or in the file `--payees` names.

```sh
epc-qr --name "Proximus" --iban "BE68 5390 0754 7034" --save proximus
epc-qr proximus --amount 42,50 --ogm 123456789002
epc-qr --list
```

- `--save key` saves every value once all checks pass, so the file never holds a
  bad IBAN. An existing key needs `--force`.
- A key as the first word starts from its saved values. A flag replaces a saved
  value. `--ogm` and `--text` fill the same field, so either one replaces both
  saved messages.
- Saved values are checked like flags on every run.
- The file is plain YAML and can be edited by hand. `--save` keeps its comments.

```yaml
proximus:
  name: Proximus
  iban: BE68 5390 0754 7034
  amount: '42.50'
```

The file holds other people's IBANs. Keep it out of any public repository.

## Format

The payload follows EPC069-12, version 002, in UTF-8, with error correction
level M. A Belgian structured message goes in the free text field, where Belgian
banks read it. The international RF reference is not supported.

The structured message has 12 digits. The last 2 are the first 10 mod 97, or 97
when that is 0.
