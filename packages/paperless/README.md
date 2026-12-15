# paperless

A CLI to search, read, file and fix documents in Paperless-ngx. It is built for
a coding agent as much as for a person: every answer is JSON with names in place
of ids, long texts come in slices, and every batch of changes is saved so that
it can be undone.

Not published. See the [root README](../../README.md) for the symlink that puts
`paperless` on your PATH. It runs from source on Node 24, with no build step.

## Setup

`~/.config/paperless/config.yaml` (or the file `$PAPERLESS_CONFIG` names):

```yaml
url: https://paperless.example.org
# Where the API token is, in the macOS Keychain. These are the defaults.
keychain:
  service: paperless-api
  account: claude
# The user that uploads get as owner, in place of the API user.
owner: harold
# Custom fields another tool owns: `when` is never written by this CLI, and on
# a document where `when` has a value, neither is any of `fields`.
protect:
  - when: Odoo ID
    fields: [Odoo ID, E-invoice, Amount]
```

The token is read from the Keychain on every run and never printed. Store it
once; the command asks for it, so it stays out of the shell history:

```sh
security add-generic-password -a claude -s paperless-api -w
```

## Commands

| Command                   | What it does                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| `taxonomy`                | Every tag, correspondent, document type, storage path and custom field, with ids, counts, matching. |
| `search [query]`          | Full-text search, or a list with `--filter key=value`. Metadata only, never the text.               |
| `doc <id>`                | One document. `--content` adds a slice of its text; `next_offset` says where the next one starts.   |
| `download <id> -o <file>` | The archived PDF, or with `--original` the file as uploaded.                                        |
| `upload <file>`           | Uploads with metadata, waits for the consume task, prints the document. Refuses a known checksum.   |
| `apply <plan.json>`       | A batch of metadata changes. Checked whole first; `--dry-run` prints from and to.                   |
| `undo <batch-id>`         | Puts back what a batch changed, field by field; a field changed since is drift and is left alone.   |
| `batches`                 | The saved batches, newest first.                                                                    |
| `api <METHOD> <path>`     | Any other REST call. Document text is left out unless `--with-content`. `--all` follows pages.      |
| `schema [path]`           | The request and answer format of a path, from the server's own OpenAPI schema, references inlined.  |

`paperless <command> --help` prints a command's flags, and
`paperless apply --help` the plan format.

## Plans and batches

A plan names documents by id and everything else by the name the Paperless UI
shows:

```json
{
  "description": "Sort the inbox",
  "changes": [
    {
      "id": 12,
      "title": "Car insurance 2027",
      "correspondent": "Example Insurance",
      "document_type": "Contract",
      "add_tags": ["insurance"],
      "remove_tags": ["inbox"],
      "custom_fields": {"Amount": "EUR450.00"}
    }
  ]
}
```

`apply` reads every document of the plan, resolves every name, checks every
custom field value against its type, and checks the `protect` rules before it
writes anything: one problem stops the whole plan. It then reads each document
again and sends one `PATCH` with only the fields that change, custom fields
merged into the ones the document has at that moment. It exits 1 when any write
failed.

Each batch is a JSON file under `~/.local/state/paperless/batches/` (or
`$XDG_STATE_HOME/paperless/`), holding the old and new values of every field it
changed. It is written whole (temporary file, then rename) before each `PATCH`
and after it, so a batch cut short still records what it did.

`undo` puts back each changed field only where the document still holds the
batch's value: a tag or custom field the batch did not touch is kept, a field
already back is skipped, and any other value is drift, which leaves the document
alone unless `--force`. Protect rules hold even with `--force`. Failed and
pending entries are undone too, as their write may have landed. Each entry
records the undo that put it back, so running `undo` again finishes a batch cut
short. `undo` writes its own batch.

The schema of `schema` is cached in `~/.cache/paperless/schema.json`; pass
`--refresh` after a Paperless update.
