export const OVERVIEW = `usage: homebox <command> [args]

Find, add and change things in a Homebox inventory. Output is JSON.

Read:
  list                     every type with its fields, tag and location
  find [words]             things and locations that match
  show <id>                everything known about one, and what is in it
  files <id> -o <dir>      saves its photos and files in a folder
  batches                  the saved changes, newest first

Write:
  apply <plan.json>        adds and changes things, with photos
  undo <batch-id>          puts back the values a batch replaced
  delete <id>              deletes a thing or a photo, after saving it
  api <METHOD> <path>      any other read, and changes to tags

An id is an asset id such as 000-016, a UUID, or the URL of a page.
homebox <command> --help prints a command's flags.
Config: ~/.config/homebox/config.yaml ($HOMEBOX_CONFIG). Key: macOS Keychain.`

export const COMMAND_HELP: Record<string, string> = {
  list: `usage: homebox list

Every type with the fields of its template, every tag and every location. Tags
and locations are written as a path: Parents > Attic > Box 1.`,
  find: `usage: homebox find [words] [--in location] [--tag t]... [--type t] [--archived] [--no-photo] [--limit N] [--page N]

Every word must be part of a name, description, note, tag, custom field,
manufacturer, model, serial number or shop. Case and accents do not matter.
Without words, lists everything the flags leave.

  --in location  in this location or any below it: Dressing, or Bedroom > Dressing;
                 what is inside another thing there is not listed, see homebox show
  --tag name     with this tag or a tag below it; several must all match
  --type name    Item, Location, or a type of your own
  --archived     archived things too
  --no-photo     only what has no photo
  --limit N      things per page, 25 by default
  --page N       page number, 1 by default`,
  show: `usage: homebox show <id>

Everything filled in on a thing or location, its photos, and its contents,
archived things included. What is empty is left out.`,
  files: `usage: homebox files <id> -o <dir>

Saves its photos and other files in the folder, and prints their paths.`,
  apply: `usage: homebox apply <plan.json|-> [--dry-run]

Adds and changes things. The whole plan is checked first: an unknown type, tag
or location, or a missing photo, stops it before any write. The old values are
saved, so that homebox undo can put them back. Exits 1 when a write failed;
the report says which.

  --dry-run  prints the changes, from and to, and writes nothing

A plan:
  {
    "description": "File the winter coats",
    "things": [
      {"type": "Location", "name": "Box 1 - Coats", "in": "Parents > Attic"},
      {"type": "Clothes", "name": "Parka, green cotton, Acme", "in": "Box 1 - Coats",
       "tags": ["jacket", "winter"], "fields": {"Size": "L", "Color": "Green"},
       "manufacturer": "Acme", "photos": ["parka.heic", "parka-label.heic"]},
      {"id": "000-016", "in": "Dressing", "add_tags": ["winter"]}
    ]
  }

With an id, the entry changes that thing, and keys left out are left alone.
Without, it adds one: name and in are needed, and type is Item by default. in
is a location's name or path, one the plan added earlier included, or the id
of the thing it is in. A location can only be in a location, and null puts it
at the top. What is in a box or thing moves with it.

Keys: name, type, in, description, quantity, tags, add_tags, remove_tags,
fields, manufacturer, model, serial, purchase_price, purchase_from,
purchase_date, warranty_until, warranty_details, insured, sold_to, sold_price,
sold_date, sold_notes, notes, add_notes, archived, photos. null clears a date,
and takes a field off. "tags", "notes" and "description" replace what is there;
add_tags, remove_tags and add_notes keep the rest. A field name no thing or
template has yet goes in "new_fields": ["Length"], next to "things".

Run one apply at a time. A photo takes some seconds to convert. After a run cut
short, homebox batches tells what is done, pending or failed.

Photos are converted to WebP at their own size, without metadata. The first
photo of a thing becomes its main one.`,
  undo: `usage: homebox undo <batch-id> [--force]

Puts back what a batch changed, value by value, and keeps later changes to
other values. A thing whose value was changed again since is left alone and
reported, unless --force. Things and photos the batch added stay. Exits 1 when
anything was left. An undo is a batch too.`,
  batches: `usage: homebox batches [--limit N]

The saved batches, newest first: id, description, counts, and each thing with
its status. After a run cut short, pending things were not finished.`,
  delete: `usage: homebox delete <id> [--photo <photo-id>]

Deletes a thing or location, or only one photo of it. Homebox has no trash, so
its record and files are saved first, in the folder the answer names. What
still holds something is refused, as that would be left without a place.`,
  api: `usage: homebox api <METHOD> <path> [--json <body> | --json-file <file|->]

Any GET below /api/v1/, such as tags, templates/<id> or groups/statistics, and
the writes with nothing to lose:

  POST tags                 {"name": "…", "parentId": "<id of the tag above>"}
  PUT tags/<id>             changes the keys given; the rest is kept
  DELETE tags/<id>          refused while something has the tag
  POST templates, POST entity-types, POST entities/<id>/maintenance
  PUT entities/<id>/attachments/<id>   {"type": "photo", "primary": true}

Every other write is refused. The server describes its API, without a key, at
<url>/swagger/doc.json.`,
}
