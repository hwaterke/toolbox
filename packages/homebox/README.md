# homebox

A CLI to find, add and change things in a [Homebox](https://homebox.software)
inventory. It is built for a coding agent as much as for a person: every answer
is JSON with names in place of ids, a plan is checked whole before the first
write, and every change is saved so that it can be undone.

Not published. See the [root README](../../README.md) for the symlink that puts
`homebox` on your PATH. It runs from source on Node 24, with no build step.
Photos need ImageMagick 7 and macOS, whose sRGB color profile they use. It is
tested against Homebox 0.27.1.

## Setup

`~/.config/homebox/config.yaml` (or the file `$HOMEBOX_CONFIG` names):

```yaml
url: https://homebox.example.org
# Where the API key is, in the macOS Keychain. These are the defaults.
keychain:
  service: homebox-api
  account: claude
```

Make the key in Homebox, under Profile > API Keys. It expires after 30 days
unless you set a date. The key is read from the Keychain on every run and never
printed. Store it once; the command asks for it, so it stays out of the shell
history:

```sh
security add-generic-password -a claude -s homebox-api -w
```

## Commands

| Command               | What it does                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `list`                | Every type with the fields of its template, every tag and every location, as paths.                  |
| `find [words]`        | Things and locations that match, with where they are. Filters: `--in`, `--tag`, `--type` and others. |
| `show <id>`           | Everything filled in on one, its photos, and what is in it.                                          |
| `files <id> -o <dir>` | Saves its photos and files.                                                                          |
| `apply <plan.json>`   | Adds and changes things, with photos. Checked whole first; `--dry-run` prints the changes.           |
| `undo <batch-id>`     | Puts back what a batch changed, value by value; a value changed since is left alone.                 |
| `batches`             | The saved batches, newest first.                                                                     |
| `delete <id>`         | Deletes a thing or one photo, after saving it to disk. Refuses a location that is not empty.         |
| `api <METHOD> <path>` | Any read of the REST API, and the few writes that cannot lose data, for tags above all.              |

`homebox <command> --help` prints a command's flags, and `homebox apply --help`
the plan format.

## Why not the API alone

- An update replaces the whole thing: what the body leaves out is erased.
  `apply` puts only the plan's changes on the thing as it is at that moment,
  reads the answer back, and fails when Homebox kept another value. A value the
  plan changes that someone else changed meanwhile is not written over.
- Homebox has no history and no trash. Batches are saved in
  `~/.local/state/homebox/batches/` (or `$XDG_STATE_HOME/homebox/`), whole
  before the first write, and what `delete` deletes in `deleted/` next to it.
- Deleting a location leaves what was in it without a place, and a location
  inside a thing is in no list. Both are refused.
- Homebox lets a thing be put inside itself, and then walks that loop until its
  memory is full. `apply` and `undo` refuse it.
- Homebox can answer 201 and lose a photo, when its thumbnail job locks the
  database. A photo that is not there afterwards is sent again.
- Homebox keeps an upload byte for byte, with the GPS position in it, and only
  Safari shows the HEIC of an iPhone. Photos are converted to WebP, at their own
  size, in sRGB, without metadata.

Known limits: `find --in` does not look inside things that hold others; runs of
`apply` at the same time can make Homebox give one asset id twice.
