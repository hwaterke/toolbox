# odoo-paperless

A CLI that archives the posted invoices, bills and credit notes of Odoo in
Paperless-ngx. Each original PDF is uploaded byte for byte, so a copy that
arrives by email is still caught by its checksum. Every Peppol e-invoice (UBL)
also becomes an `E-invoice` document: a French PDF/A-3b rendering, made for OCR,
with the original XML embedded byte-exact. Documents already in Paperless are
linked, not uploaded a second time.

Not published. See the [root README](../../README.md) for the symlink that puts
`odoo-paperless` on your PATH. It runs from source on Node 24, with no build
step, and needs Typst 0.15 on PATH to render.

## Usage

```sh
odoo-paperless sync --dry-run     # print the plan, write nothing
odoo-paperless sync               # carry it out
odoo-paperless sync --since 2026-03-01
odoo-paperless render bill.xml -o /tmp/bill.pdf
```

| Command and flag     | What it does                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `sync`               | Brings every posted move into Paperless. Idempotent: run it again at any time.                       |
| `--since YYYY-MM-DD` | Only the moves whose invoice date is on or after that day.                                           |
| `--dry-run`          | Prints what would be done. Makes no write call, to Odoo or to Paperless.                             |
| `--config file`      | Reads this `config.yaml` instead of the default one. Its `.env` is read from the same directory.     |
| `render <file.xml>`  | Writes the `E-invoice` PDF of a local UBL file, next to it as `.pdf`. Prints the path of the output. |
| `-o, --output file`  | Writes the PDF there instead.                                                                        |
| `--force`            | Replaces an existing output. Without it, an existing file is never overwritten.                      |

`odoo-paperless --help` lists the commands, and
`odoo-paperless <command> --help` prints a command's flags.

`sync` prints one line per move on stdout, such as:

```
INV/2026/00012: skip
BILL/2026/03/0004 (F-2026-118): original checksum match #412 (fill Odoo ID); render and upload e-invoice
BILL/2026/03/0005 (2026-0042): upload original; render and upload e-invoice
```

When Odoo refuses a call with 429 (too many requests), sync waits and sends it
again, up to five times, so a full run can pause for a minute or two.

A move that fails is printed on stderr, with the reason, and the other moves
carry on. The exit code is then 1. Nothing marks a move as done except its
documents in Paperless, so the next run retries it. A failure is one of:

- `missing file`: the move has no PDF and no UBL in Odoo;
- `unmapped partner`: its VAT number is not under `correspondents` in
  `config.yaml`. After the moves, sync prints each unmapped partner once, next
  to the closest correspondent name in Paperless;
- `ambiguous`: several documents could be its original, and sync does not guess
  (see [Matching](#matching-an-existing-document));
- a conflict, such as two originals carrying the same `Odoo ID`.

Odoo is only ever read: the client can call `search_read` and `read`, nothing
else. A later change to a move in Odoo is not followed.

## What Paperless gets

Every `account.move` of type `out_invoice`, `out_refund`, `in_invoice` or
`in_refund`, in state `posted`. Journal entries, drafts and cancelled moves are
left out.

| What Odoo has | What Paperless gets                              |
| ------------- | ------------------------------------------------ |
| PDF + XML     | original (`Invoice`/`Credit note`) ↔ `E-invoice` |
| XML only      | `E-invoice`                                      |
| PDF only      | original (`Invoice`/`Credit note`)               |
| no file       | nothing; reported as `missing file`, exit 1      |

- **`Invoice` and `Credit note` are always an original PDF**: the supplier's,
  Odoo's, or one you uploaded. For a customer invoice it is Odoo's invoice PDF,
  with the Factur-X file Odoo embeds in it. For a bill it is the main
  attachment, the PDF Odoo extracted from the UBL, or else the first PDF
  embedded in the UBL. Only that one is archived; any other PDF on the move is
  named in the output (`not uploaded: …`).
- **`E-invoice` is always the rendering**, made for every move that has a UBL
  file.
- **`Odoo ID`** holds the `account.move` id on every document of the move. It is
  the only state: there is no local state file.
- **`Amount`** is set on exactly one document per move: the original when there
  is one, otherwise the `E-invoice`. It is the signed total including VAT, such
  as `EUR-90.75` on a credit note. When an original turns up later for an
  XML-only move, sync links it, sets its `Amount` if empty, and clears the
  `Amount` on the `E-invoice`.
- **The `E-invoice` field** of the original points to its `E-invoice`, and the
  `E-invoice`'s own field points back.

A new document gets, set explicitly: its document type; its correspondent; the
invoice date as created date; the company tag, plus `peppol` when the move has a
UBL; the Purchase storage path for a bill, Sales for a customer invoice; its
`Odoo ID`; and the invoice number as title, or `<number> (e-invoice)` on the
`E-invoice`. Never `paid` and never an inbox tag: Paperless adds its inbox tags
on consume whatever the upload says, so sync sets the tags again right after.

The invoice number is Odoo's `ref` for a bill and its `name` for a customer
invoice.

## Matching an existing document

For a move whose original is not linked yet, on every run:

1. a document with the same SHA-256 as the original PDF;
2. otherwise an `Invoice` or `Credit note` of the move's correspondent, with no
   `Odoo ID` yet, whose OCR text contains the invoice number, both compared
   without spaces, `/`, `-` and `.`. The label printed before the number varies
   by supplier, so only the number is looked for;
3. several matches are narrowed to those dated on the invoice date, then to
   those whose `Amount` is the move's total. A narrowing step that would keep no
   candidate is skipped. If more than one is left, the move is reported
   `ambiguous` with the candidate ids. The whole move fails, `E-invoice`
   included, until you set `Odoo ID` on the right document by hand.

A matched document gets its `Odoo ID`, and its empty fields are filled: document
type, correspondent, storage path, `Amount`, the `E-invoice` link, and its tags
only when it has none. Each field filled is printed. A field that has a value is
never changed. A missing `E-invoice` companion is added.

The CLI owns the `E-invoice` documents and may change their fields.

**To replace an `E-invoice`**, for example after a change to the layout, delete
it in Paperless and run `sync`. Paperless leaves the deleted id in the
original's `E-invoice` field, even after the trash is emptied, so sync looks up
once per run every link to a document that no longer exists, and treats it as no
link: it renders and uploads a new `E-invoice`, links both ways, and prints
`(stale E-invoice link #n)`.

## Configuration

`$XDG_CONFIG_HOME/odoo-paperless/config.yaml`, by default
`~/.config/odoo-paperless/config.yaml`, or the file `--config` names. Every
Paperless name is the one its UI shows; nothing is hardcoded. An unknown key is
an error, so a typo is not silently ignored.

```yaml
odoo:
  url: https://odoo.example.com
paperless:
  url: http://paperless.example.org:8000
documentTypes:
  invoice: Invoice
  creditNote: Credit note
  eInvoice: E-invoice
customFields:
  odooId: Odoo ID
  amount: Amount
  eInvoice: E-invoice
tags:
  company: example-co
  peppol: peppol
storagePaths:
  purchase: Example - Purchase
  sales: Example - Sales
correspondents: # VAT number in Odoo: correspondent in Paperless
  BE0000000097: Exemple Fournisseur
  BE 0000.000.196: Client Fictif
```

`correspondents` may start empty: `sync --dry-run` lists every partner that
needs a line. VAT numbers are compared without spaces, dots or dashes.

The secrets live in `.env`, in the same directory as `config.yaml`:

```sh
ODOO_API_KEY=…
PAPERLESS_TOKEN=…
```

It is read with `process.loadEnvFile`. A variable already set in the environment
wins over the file, and the file may be absent when both are set. Sync warns
when group or others can read it; `chmod 600` it.

Nothing is macOS-only, so it can run on Linux or in Docker.

## Paperless prerequisites

The CLI never changes the Paperless schema. Create these by hand first, under
the names in `config.yaml`:

- the document types `Invoice`, `Credit note` and `E-invoice`;
- the custom fields `Odoo ID` (integer), `Amount` (monetary) and `E-invoice`
  (document link);
- the company tag and the `peppol` tag;
- the Purchase and Sales storage paths;
- a correspondent for every name in `correspondents`.

A missing one fails `sync` with a message naming it and the config key.

Tested against paperless-ngx 3.3 (API version 10). Paperless works through its
queue one document at a time, and every save of a document is a task there: with
indexing for its AI features turned on, a move with an `E-invoice` costs about
100 s, and a first backfill takes about a minute and a half per move.

## `fonts/`

The `E-invoice` is compiled with `--ignore-system-fonts`, so the same input
gives the same PDF on macOS and Linux. Typst has DejaVu Sans Mono built in but
no sans, so DejaVu Sans, regular and bold, is bundled in `fonts/` with its
licence.

## Decisions

**The `E-invoice` layout** is made for text extraction. Paperless keeps the text
of `pdftotext -layout`, with the whitespace collapsed, so the layout puts one
fact on one line:

- Every block is full width and stacked, in reading order: title; header fields
  (number, dates, credited invoices, your reference, currency); supplier;
  customer; lines; VAT summary per rate; totals; payment; notes; and once, at
  the end, a sentence saying it was rendered from the Peppol e-invoice and that
  the original XML is attached. Nothing sits side by side outside a table row.
- Each fact is one `Label : value` line, with a label that says whose:
  `N° TVA du fournisseur :`. Addresses go on several lines under their label.
- Each total is its own `Label : montant` line: Total HTVA, Total TVA, Total
  TVAC, then Montant à payer, or Montant à rembourser on a credit note. Remises,
  Frais, Déjà payé and Arrondi appear only when not zero, and Total HTVA des
  lignes only when Remises or Frais does.
- Text is DejaVu Sans 9.5 pt. Numbers and identifiers are DejaVu Sans Mono, so
  OCR does not take a 0 for an O.
- Amounts are written `1021,00 €`: exactly 2 decimals and no thousands
  separator, so OCR does not split them. Dates are `2026-03-02`.
- HTML entities, which some senders double-escape, are decoded. VAT numbers are
  in capitals, without spaces, dots or dashes. A Belgian structured
  communication is written `+++123/4567/89012+++`.
- An IBAN found only in the payment terms is printed with them, not on an `IBAN`
  line.
- The footer of every page names the invoice and the page, `Page x / y`. The PDF
  metadata has a title, the supplier as author, a one-line description and
  keywords.
- The UBL is embedded byte-exact as a PDF/A-3b attachment, `AFRelationship`
  Source.

**Rejected:**

- The XML as a `.txt` document. Paperless refuses XML, since it sniffs the
  content whatever the name; inside the `E-invoice` PDF it travels intact.
- The XML embedded in the originals: they must stay byte for byte, so their
  checksum still matches a copy received by email.
- Factur-X or ZUGFeRD in the `E-invoice`: the UBL stays its attached Source.
- Parties and totals side by side, which `pdftotext -layout` merges into one
  line.
- Keychain for the secrets: macOS-only, where `.env` runs anywhere.
- Chromium to render, and the OpenPeppol XSLT, whose licence is unclear.
- A duplicate check on the Paperless side: Paperless 3 consumes duplicates, so
  sync looks a document up by `Odoo ID` and by checksum before any upload.
- fast-xml-parser, which matches elements by prefix and brings six dependencies.
  `@xmldom/xmldom` has none, and elements are found by namespace URI.
