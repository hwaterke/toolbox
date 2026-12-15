# @hwaterke/paperless-client

The transport for the Paperless-ngx REST API that `paperless` and
`odoo-paperless` share: authenticated requests with errors that say what to fix,
every page of a list, raw responses for downloads, and the wait for an upload's
consume task. It speaks API version 10, which paperless-ngx 3.3 answers.

It knows nothing about documents, tags or plans; each CLI builds its own
semantics on it.

```ts
import {PaperlessClient} from '@hwaterke/paperless-client'

const client = new PaperlessClient({url, token})
const tags = await client.all('tags', Tag)
const answer = await client.request('PATCH', '/api/documents/12/', body)
```
