/** `epc-qr --help`. */
export const HELP = `usage: epc-qr [payee] [--name n] [--iban i] [--amount a] [--bic b]
              [--ogm m | --text t] [--png file] [--save payee] [--force]
       epc-qr --list

Draws an EPC QR code (SEPA QR, GiroCode) for a transfer in euro, then prints
what it holds. Scan it with a bank app instead of typing the details. Every
value is checked before anything is drawn.

  --name n       who receives the money, at most 70 characters
  --iban i       their IBAN, spaces allowed; the checksum is checked
  --amount a     42.50 or 42,50; without it, you type the amount in the app
  --bic b        their BIC; only needed outside the EEA
  --ogm m        Belgian structured message, +++123/4567/89002+++; the
                 checksum is checked
  --text t       free text, at most 140 characters; not with --ogm
  --png file     save the QR code as an image instead of drawing it

Saved payees:
  payee          start from the values saved under this key; a flag replaces
                 a saved value, and --ogm or --text replaces either message
  --save payee   save every value under this key, once all checks pass
  --list         print every saved key and name
  --payees file  read and save payees here instead of
                 ~/.config/epc-qr/payees.yaml

  --force        let --png replace a file and --save replace a payee`
