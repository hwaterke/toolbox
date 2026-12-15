export const OVERVIEW = `usage: paperless <command> [args]

Search, read, file and fix documents in Paperless-ngx. Output is JSON.

Read:
  taxonomy                 tags, correspondents, document types, storage paths, custom fields
  search [query]           documents, metadata only
  doc <id>                 one document; its text in slices with --content
  download <id> -o <file>  the archived PDF, or the original with --original
  batches                  the saved batches, newest first
  schema [path]            the API's request and answer format, from the server

Write:
  upload <file>            a new document, with its metadata
  apply <plan.json>        a batch of metadata changes, saved so it can be undone
  undo <batch-id>          puts back the values a batch replaced
  api <METHOD> <path>      any other REST call

paperless <command> --help prints a command's flags.
Config: ~/.config/paperless/config.yaml ($PAPERLESS_CONFIG). Token: macOS Keychain.`

export const COMMAND_HELP: Record<string, string> = {
  taxonomy: `usage: paperless taxonomy

Every tag, correspondent, document type, storage path and custom field, with
its id, document count and matching rule.`,
  search: `usage: paperless search [query] [--filter key=value]... [--sort field] [--limit N] [--page N]

Full-text search, or a plain list without a query. Prints metadata with names,
never the text.

  --filter key=value  any documents list filter, such as tags__id__all=3,
                      correspondent__isnull=true or created__date__gte=2026-01-01
  --sort field        ordering, such as -created (the default without a query)
  --limit N           documents per page, 25 by default
  --page N            page number, 1 by default`,
  doc: `usage: paperless doc <id> [--content] [--max-chars N] [--offset N] [--notes]

One document's metadata, with names, and content_length.

  --content       adds a slice of its OCR text; next_offset is where the next
                  slice starts, null after the last one
  --max-chars N   slice length, 8000 by default
  --offset N      slice start, 0 by default
  --notes         adds its notes`,
  download: `usage: paperless download <id> -o <file> [--original] [--force]

  -o, --output file  where to write it
  --original         the file as uploaded, not the archived PDF
  --force            replaces an existing file`,
  upload: `usage: paperless upload <file> [--title t] [--created YYYY-MM-DD] [--correspondent name]
                        [--type name] [--storage-path name] [--tag name]... [--field Name=value]...

Uploads, waits until Paperless has consumed the file, and prints the new
document. A file Paperless already has (same checksum) is refused. Every name
must exist. With --tag, the document ends with exactly those tags, so no inbox
tag; without, Paperless adds its inbox tag (pass --tag inbox to keep it with
others). A --field value is checked against the field's type:
--field Amount=EUR12.50. The fields a protect rule names as "when" cannot be
set. With owner in the config, the new document gets that owner. An upload is
no batch: undo cannot remove it.`,
  apply: `usage: paperless apply <plan.json|-> [--dry-run]

Applies a batch of metadata changes. The whole plan is checked first: an
unknown name, a value of the wrong type, a title over 128 characters, or a
change to a field the config protects stops it before any write. The old
values are saved, so that paperless undo can put them back. Exits 1 when any
write failed; the report says which.

  --dry-run  prints the changes, from and to, and writes nothing

A plan:
  {
    "description": "Sort the inbox",
    "changes": [
      {"id": 12, "title": "Car insurance 2027", "created": "2026-12-01",
       "correspondent": "AXA", "document_type": "Contract", "storage_path": "Private - Other",
       "add_tags": ["insurance"], "remove_tags": ["inbox"],
       "custom_fields": {"Amount": "EUR450.00"}}
    ]
  }

Keys left out are left alone. null clears a correspondent, type or path.
"tags" sets the whole list. "remove_custom_fields": ["Name"] takes fields off.`,
  undo: `usage: paperless undo <batch-id> [--force]

Puts back the values a batch replaced, field by field, on the documents as
they are now: tags and custom fields the batch did not touch are kept. A
document changed since in one of the batch's own fields is skipped and
reported as drifted, unless --force. Protect rules hold even with --force.
Entries already undone are skipped, so running undo again finishes one cut
short. Exits 1 when any document was not put back.`,
  batches: `usage: paperless batches [--limit N]

The saved batches, newest first: id, description, counts, undo links.`,
  api: `usage: paperless api <METHOD> <path> [--json <body> | --json-file <file|->] [--all] [--with-content]

Any REST call. The path may leave out /api/: tags/, documents/12/notes/,
documents/bulk_edit/. Prints the JSON answer.

  --json body       the request body, as JSON
  --json-file file  the body from a file, or - for stdin
  --all             for a GET of a list, follows every page and prints the items
  --with-content    keeps documents' OCR text, which is left out by default

Look up a request's format with: paperless schema <path>`,
  schema: `usage: paperless schema [path] [--method M] [--list] [--refresh]

The request and answer format of an API path, with every reference written
out, from the running server's OpenAPI schema (cached).

  path         /api/documents/bulk_edit/, or documents/12/ for documents/{id}/
  --method M   only that method
  --list       lists the paths, those containing path when given
  --refresh    fetches the schema again, after a Paperless update`,
}
