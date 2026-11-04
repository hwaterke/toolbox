/** `odoo-paperless --help`: what the tool is for and every command. */
export const OVERVIEW = `usage: odoo-paperless <command> [args]

Archives the posted invoices, bills and credit notes of Odoo in Paperless-ngx.
Each original PDF is uploaded byte for byte, and every Peppol e-invoice also
becomes a French PDF/A-3b with the original XML attached.

commands:
  sync [--since date] [--dry-run]       bring every posted move into Paperless
  render <invoice.xml> [-o out.pdf]     turn a UBL file into the e-invoice PDF

Run odoo-paperless <command> --help for a command's options.`

/** `odoo-paperless <command> --help`, by command. */
export const COMMAND_HELP: Record<string, string> = {
  sync: `usage: odoo-paperless sync [--since YYYY-MM-DD] [--dry-run] [--config file]

Brings every posted invoice, bill and credit note from Odoo into Paperless.
Documents already in Paperless are linked, not uploaded again. Odoo is only
read. Prints one line per move; a move that fails is reported and the others
carry on, and the exit code is 1.

  --since date    only the moves dated on or after this day
  --dry-run       print what would be done, and write nothing
  --config file   read this config.yaml instead of
                  ~/.config/odoo-paperless/config.yaml`,

  render: `usage: odoo-paperless render <invoice.xml> [-o out.pdf] [--force]

Turns a Peppol UBL invoice or credit note into a French PDF/A-3b, with the
XML attached byte for byte. Needs typst on PATH.

  -o, --output f   write the PDF here (default: next to the input, as .pdf)
  --force          replace the output if it exists`,
}
