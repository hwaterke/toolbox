# toolbox

A monorepo of Node + TypeScript command line tools and the small libraries they
share.

## Packages

Eight CLIs, under `packages/`:

| Package                                     | What it does                                                                                                                                                                                                                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`epc-qr`](packages/epc-qr)                 | Draws an EPC QR code for a SEPA transfer, to scan with a bank app, after checking the IBAN and the Belgian structured message. Saves payees with their defaults. One command, no subcommands.                                                                                    |
| [`exif-datify`](packages/exif-datify)       | Renames media files from their Exif metadata, and repairs dates that cameras got wrong. Commands: `rename`, `set-date`, `dji-shift`, `gopro`, `nikon`, `rotate`, `strip`, `group-by-model`, `find-low-resolution`.                                                               |
| [`fs-indexer`](packages/fs-indexer)         | Indexes a filesystem into a SQLite database — sizes, hashes, Exif — so duplicates can be found without re-reading the files. Commands: `crawl`, `hash`, `exif`, `sync`, `verify`, `info`, `lookup`.                                                                              |
| [`homebox`](packages/homebox)               | Finds, adds and changes things in a Homebox inventory, for an agent or a person: JSON answers with names, photos converted to WebP, changes that can be undone. Commands: `list`, `find`, `show`, `files`, `apply`, `undo`, `batches`, `delete`, `api`.                          |
| [`odoo-paperless`](packages/odoo-paperless) | Archives the posted invoices, bills and credit notes of Odoo in Paperless-ngx: each original PDF byte for byte, and every Peppol e-invoice as a French PDF/A-3b with its XML attached. Commands: `sync`, `render`.                                                               |
| [`paperless`](packages/paperless)           | Searches, reads, files and fixes documents in Paperless-ngx, for an agent or a person: JSON answers with names, text in slices, batches of changes that can be undone. Commands: `taxonomy`, `search`, `doc`, `download`, `upload`, `apply`, `undo`, `batches`, `api`, `schema`. |
| [`photo-archive`](packages/photo-archive)   | Files already-renamed media into the photo archive, and checks the archive against its layout rules. Commands: `ingest`, `lint`, `undo`.                                                                                                                                         |
| [`tasks`](packages/tasks)                   | Lists, finds, creates and checks a repo's `tasks/` folder: one Markdown file per task, written for coding agents. Commands: `new`, `list`, `find`, `deps`, `check`.                                                                                                              |

Three libraries they depend on:

| Package                                                   | What it does                                                          |
| --------------------------------------------------------- | --------------------------------------------------------------------- |
| [`@hwaterke/file-utils`](packages/file-utils)             | Filesystem traversal and file-move helpers.                           |
| [`@hwaterke/media-probe`](packages/media-probe)           | Reads metadata out of media files via `exiftool`.                     |
| [`@hwaterke/paperless-client`](packages/paperless-client) | The Paperless-ngx REST transport of `paperless` and `odoo-paperless`. |

## No build step

There is no `dist`, no `tsc -b`, no bundler. Node 24 strips TypeScript types
natively, so every CLI runs straight from its `.ts` source. `tsc --noEmit`
survives as the typechecker only.

Two rules keep it that way, and both are enforced by the shared
`tsconfig.base.json`:

- **`erasableSyntaxOnly`** rejects any syntax Node cannot strip — `enum`,
  constructor parameter properties. Without it those compile fine and then fail
  at runtime.
- **Relative imports end in `.ts`**, not `.js`, alongside
  `allowImportingTsExtensions`. Node rewrites no specifiers.

Workspace dependencies resolve because pnpm links them as symlinks and Node
follows the real path, which lands outside `node_modules`. Anything that turns a
workspace dependency into a real directory — `pnpm deploy`, `npm pack`, copying
`node_modules` into a container — breaks this. Use
`pnpm install --filter <pkg>...` and keep the workspace layout.

## Requirements

- Node 24 — pinned in `mise.toml`
- pnpm — pinned by the root `packageManager` field and installed by corepack,
  which `mise` enables in a post-install hook
- `exiftool`, for `exif-datify`, `media-probe` and `fs-indexer exif`
- Typst 0.15, for `odoo-paperless`, which renders e-invoice PDFs with it; CI
  installs the same version
- `pdftotext`, from poppler or xpdf, for the `odoo-paperless` tests, which read
  the text of the e-invoice PDFs as Paperless does
- ImageMagick 7, for the photos of `homebox`
- Python 3.12 and `uv`, for the `fs-indexer` raw-hash helper in
  `packages/fs-indexer/python`

## Setup

```sh
mise install
pnpm install
```

## Putting the CLIs on PATH

Symlink each CLI's entry point into a directory already on your PATH. The
symlink is the whole distribution mechanism — nothing is published.

```sh
ln -s "$PWD/packages/epc-qr/bin/run.ts"         ~/.local/bin/epc-qr
ln -s "$PWD/packages/exif-datify/bin/run.ts"    ~/.local/bin/exif-datify
ln -s "$PWD/packages/fs-indexer/bin/run.ts"     ~/.local/bin/fs-indexer
ln -s "$PWD/packages/homebox/bin/run.ts"        ~/.local/bin/homebox
ln -s "$PWD/packages/odoo-paperless/bin/run.ts" ~/.local/bin/odoo-paperless
ln -s "$PWD/packages/paperless/bin/run.ts"      ~/.local/bin/paperless
ln -s "$PWD/packages/photo-archive/bin/run.ts"  ~/.local/bin/photo-archive
ln -s "$PWD/packages/tasks/bin/run.ts"          ~/.local/bin/tasks
```

oclif resolves its commands through the symlink, and `epc-qr`, `homebox`,
`odoo-paperless`, `paperless` and `tasks` parse their own arguments, so every
CLI works from any directory.

## Development

Run from the repository root:

```sh
pnpm run typecheck   # tsc --noEmit across every package
pnpm run lint        # oxlint, with type-aware rules
pnpm run test        # vitest across every package
pnpm run format      # prettier
```

Renovate raises grouped dependency updates weekly. Nothing auto-merges.

## Publishing

Nothing here is published. `exif-datify` and `fs-indexer` were once on npm and
`@hwaterke/file-utils` and `@hwaterke/media-probe` on JSR; all four are
deprecated or archived and point back here. The four original repositories are
archived on GitHub — their history lives in this repository, imported in full.

## License

MIT. See [LICENSE](LICENSE).
