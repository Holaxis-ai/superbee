# Superbee View protocol

This file is the repository authority for the contract a bundle View's code speaks to the host
that frames it. One implementation answers a View's requests on every OSS host:
`@superbee/view-host/view-requests` (`packages/view-host/src/view-requests.ts`) holds the request
grammar and the answer to each data request, and reaches bundle data only by running a named
operation. Two shells sit around it. `@superbee/view-runtime` (`packages/view-runtime/src/bridge.ts`)
is the laptop's, for the OSS web shell, the OSS MCP app and the static publication bridge; it runs
the operations over the bundle's own store. `@superbee/view-host` (`packages/view-host/src/view-bridge-host.ts`)
is the browser's, for a page that runs the operations through its own door; the hosted Workspace
Next serves Views through it. Each shell owns its transport, admission, `hello` and its declared
capabilities. The Portal and the classic hosted workspace implement hosts of the same contract. Code and tests are behavior evidence,
not separate protocol specifications. The storage seam between a shell and its server is a
different contract: see [WIRE-PROTOCOL.md](WIRE-PROTOCOL.md).

Every View authored against this document runs unchanged in every host. A host may honor fewer
query features, refuse writes, or add an extension, but it says so in the `hello` reply and it
refuses what it does not offer with an error reply. Nothing is silently dropped.

The bundle-installed authoring reference (`examples/views/references/view-authoring-v0.md`,
carried by View-bearing recipes) is a short pointer to this document plus a copy of the reference
client below. The conformance fixture View in `examples/views/conformance/` exercises every request
type and reports one row per type; other hosts byte-copy that View and name the revision they ran.

## Definition, admission and sandbox

A View is one self-contained HTML entry under `views/...` plus a `type: View` registry document
under `views-registry/...` (`parseRegistration` in `@superbee/core/page`). The registry document
declares `access`: `none`, `bundle-read` or `bundle-propose`; anything else fails closed to `none`.
Entry bytes are admitted by `admitActiveView`: at most 512 KiB of UTF-8 `text/html`. Every host
frames the entry as an opaque-origin, script-only sandbox with `connect-src 'none'`, so the only
channel to bundle data is `postMessage` to the parent. Inline everything; no external hosts.

## Envelope

A request is a plain JSON object carrying `bridge` (`"v0"`, or `"v1"` for the two v1 requests),
`type`, and an `id` of at most 128 UTF-8 bytes. The reply echoes `bridge` and `id` with `type`
`"<request type>:result"` and a `result`, or `type: "error"` with `error: { code, message }`.
Requests carry exactly the keys named below; an extra key is malformed (`USAGE`).

The View accepts only messages whose `event.source` is `window.parent`. The host accepts only
messages from the exact current frame and validates every request before touching bundle data.

## Requests

| type | bridge | payload | reply `result` |
| --- | --- | --- | --- |
| `hello` | v0 | none | `{ bundle: { root, name }, mode, protocol: "v0", grant, host }` |
| `query` | v0 | `{ params: { type?, prefix?, field?, open?, limit?, order? } }` | `{ rows: DocHead[], count, more? }` |
| `read` | v0 | `{ docId }` | `{ id, frontmatter, body }` |
| `read-versioned` | v1 | `{ docId }` | `{ doc: { id, frontmatter, body }, version }` |
| `render-document` | v0 | `{ docId }` | `{ document: { id, version }, html, bounded }` |
| `edges-page` | v0 | `{ params: { from?, to?, text?, after?, titles? } }` | `{ edges: { from, to, text }[], next?, titles? }` |
| `edges` | v0 | `{ params: { from?, to?, text? } }` | `{ edges: { from, to, text }[], count }` |
| `graph` | v0 | `{ includeBodies? }` | `{ okfVersion, documents, relationships, counts }` |
| `relationships` | v0 | `{ docId, cursor? }` | `{ documentId, rows, cursor?, skipped? }` |
| `subscribe` | v0 | none | `{ ok: true }`, then `change` events |
| `host` | v0 | `{ capability, input? }` | `{ capability, output }` |
| `open-page` | v0 | `{ pageId }` (`id` optional) | none on success; an error reply when refused |
| `action.propose` | v1 | `{ requestId, action }` | `action.result` from the shell, or an error reply |

`DocHead` is `{ id, version, frontmatter }`: the head projection CLI `list` uses, never a body.
`docId` is one canonical bundle-relative document id (no leading slash, no backslash, no empty,
`.` or `..` segment) of at most 512 UTF-8 bytes, the operations' rule for a document id; any other
answers `USAGE`.

### `hello`

`grant` is `"read"` for `access: bundle-read` and `"propose"` for `access: bundle-propose`. A host
that performs no writes answers `"read"` regardless of the declaration.

`host` is the host descriptor:

```json
{
  "kind": "oss",
  "capabilities": ["edges", "edges-page", "graph", "open-page", "query.count", "query.field-or", "query.kind-projection", "query.newest", "query.open", "render-document", "subscribe-deltas"],
  "limits": { "query": 500, "edges": 1000, "graphDocuments": 1000, "graphRelationships": 10000, "replyBytes": 2097152 }
}
```

`kind` is `"oss"`, `"portal"` or `"hosted"`. `capabilities` is a sorted list of names from the
registry below; a View feature-detects here instead of guessing from `kind` or `mode`. `limits` are
host-declared ceilings; `0` means the host does not offer the request at all. The OSS service
declares exactly the limits it enforces (`BRIDGE_SERVICE_LIMITS`).

A host that embeds the View as its page (no border, the host's own title bar) adds two optional
fields to `host`. `frame` is `{ "title": "host", "height": "content", "maxHeight": <px> }`:
the host has printed the View's name, so the View may hide its own masthead, and the host sizes
the frame to the height the View reports through `frame.resize`, between its floor and
`maxHeight`. The floor is the host's own minimum, unspecified here but never less than the
window the host leaves under its chrome; a host may also damp reports, ignoring one that repeats
a growth pattern so a document whose height follows the frame cannot feed back. The echoed
`height` is what the host applied; a View must not re-report from the echo. A View that never
reports keeps the floor and owns its own scroll; a View reports a height or keeps the window,
never both. `theme` is the host's own resolved design tokens: `scheme` is `"light"` or `"dark"`,
and `ground`, `surface`, `text`, `muted`, `accent`, `border`, `focus`, `fontSans`,
`fontDisplay`, `fontMono`, `radius` and `spacing` are CSS value strings; a View may adopt them as
`--sb-*` custom properties and looks native, or ignore them and keep its own brand. Both are absent on the OSS
shell and on Portal; a View that ignores them draws exactly as before. The authoring reference's
"Sizing, title and theme" section shows the two layouts a View picks between.

`bundle.root` is a filesystem path on the OSS web shell in `--dir` mode and `null` elsewhere;
Portal and hosted hosts may put an opaque artifact or slot id there. `bundle.name` is the display
name the shell shows, never an internal identifier. `mode` is host-specific (`dir`, `remote`,
`local-mcp`, `snapshot`, ...) and is informational only.

### `query`

`params` accepts only `type`, `prefix`, `field`, `open`, `limit` and, on a host that declares
`query.newest`, `order`. Any other key, or `order` on a host without `query.newest`, answers
`USAGE`. So does a feature the host does not declare: a `field` with more than one value on a host
without `query.field-or`, and `open: true` on a host without `query.open`. A host never answers
such a query by ignoring the feature.

- `type` (string, at most 256 bytes, trimmed, nonempty) and `prefix` (string, at most 512 bytes,
  trimmed, nonempty) are storage-side facets: an exact frontmatter `type` and a canonical
  bundle-relative id prefix (a canonical id, optionally followed by `/`). A prefix that is not
  canonical answers `USAGE`.
- `limit` is a safe integer from `0` to the host's `limits.query`; `0` or absence means the host's
  maximum, and a larger value answers `USAGE`. `count` is the number of rows that matched after
  `field` and `open` filtering and before the cap, matching CLI `list`. A host without
  `query.count` returns `count` equal to the rows it returned.
- `more` is optional. `more: true` means the cap (the request's `limit`, or `limits.query`) may
  have cut matching rows from the reply; absent means the reply holds every match. A host with
  `query.count` sets it exactly when `count` is above the rows returned. A host without
  `query.count` cannot give a total, so it sets it whenever it returned as many rows as the cap
  allowed. A View shows a visible "showing the first N" note when `more` is true or `count` is above
  the rows it got.
- `field` is one filter string, at most 1024 bytes, trimmed, nonempty; its key and each value are
  at most 256 bytes, with at most 32 values, or the query answers `USAGE`. Its exact grammar is
  the one `applyQuerySelectionFilters` in `@superbee/core` applies:
  1. Split at the first `=`. If there is no `=`, or the key before it is empty, the filter is
     ignored and no rows are removed.
  2. `key` is the text before `=`, trimmed. `values` is the text after `=`, split on `,`, each
     value trimmed, empty values dropped. An empty `values` list matches nothing.
  3. A row matches when any value matches (OR). More than one value needs `query.field-or`; a host
     without it answers `USAGE`. For every key except `progress_status` the row's
     raw frontmatter value is coerced: absent or `null` becomes an empty list, an array stays a
     list, a scalar becomes a one-element list, every element becomes a string, and the value must
     be a member. Scalars and arrays therefore use the same membership rule as CLI `list`.
  4. `progress_status` is a logical Kind field. The host resolves the physical field for the
     bundle's OKF edition (`status` on 0.1, `superbee_progress_status` on 0.2) through the Kind
     convention governing the row's `type`; a row whose `type` has no governing Kind does not match.
- `open: true` drops terminal rows exactly like CLI `list --open`: a row is dropped when the Kind
  convention governing its `type` declares `fields.terminal` and the row's own value for such a
  field is in the terminal set. A row with no governing Kind is kept; a bundle whose Kinds declare
  no terminal set drops nothing. `open: false` is accepted and means absent. `open: true` needs
  `query.open`; a host without it answers `USAGE`.
- `order` is `"id"` or `"newest"`; any other value answers `USAGE`. It decides the row order and
  therefore which rows a capped reply keeps:
  - `"id"`, or absence, orders rows by canonical id in UTF-16 code-unit order through
    `compareCodeUnits` in `@superbee/core/code-unit-order`. This is independent of the host's locale
    and ICU data. It changes the earlier local locale-based order for punctuation, case and some
    non-ASCII IDs, including which rows a capped reply keeps. It does not normalize IDs.
  - `"newest"` is CLI `list` and `home` order. Rows sort by their meaningful-change time, newest
    first: `generated.at` when the frontmatter has it (even when it is invalid), else `timestamp`,
    parsed under the bundle's OKF edition (0.2 requires an ISO instant with an explicit offset; 0.1
    is permissive). Rows with a missing or unparseable time follow every timed row. Every tie,
    including that untimed tail, breaks by canonical id in UTF-16 code-unit order, which is
    platform-independent. The host orders every matching row after `field` and `open` filtering
    and then applies `limit`, so `limit: 20` is the 20 most recently changed rows, and `count`
    keeps its meaning. `compareByMeaningfulChange` in `@superbee/core/query-order` is the one
    comparator; `packages/view-runtime/test/fixtures/query-newest-order.json` is the shared row
    table every host checks its order against. There is no cursor: a View that needs more than
    `limits.query` rows narrows the query instead. On a host that reads `documents.query.v1` (every
    OSS host and `@superbee/view-host`) a `newest` reply holds at most 100 rows, one page of the
    operation, which pages only in id order: past 100 matches it answers the newest 100 with
    `count` and `more: true`, whatever the `limit`.

On every OSS host and on `@superbee/view-host`, a `query` runs `documents.query.v1` by one shared
rule (`readQueryPages` in `@superbee/view-host/query-pages`). In id order the host reads it a page
of at most 100 rows at a time, each page starting after the last id of the one before, until it has
`limit` rows or a page comes back short. The pages are separate reads, not one snapshot: a document
written while the pages are read is answered at whichever version its page read, or missed when
its id sorts before a page already read, and never answered twice. `count` past `limit` is one more
read, never below the rows answered. A read that fails fails the whole `query` with its error; a
View never receives part of the rows. On `@superbee/view-host` each page is its own call to the
page's `execute`, so one `query` is up to six calls (five pages and the count). A document the operation cannot carry (frontmatter that does
not parse, or is over 16 KiB as JSON) is named in `skipped` with its reason and left out of the
rows and the count; `skipped` names at most 20 per page.

Rows carry full frontmatter. A host with `query.kind-projection` also projects logical Kind fields
(such as `progress_status`) beside the raw coordinate, so a View never needs to know the physical
field an edition selects. The same projection applies to `read` and `read-versioned`.

### `read` and `read-versioned`

Both return one canonical document with the logical Kind projection above. `read-versioned` also
returns the content-addressed `version` from the same read; use it as `expectedVersion` for a
proposal. A missing document answers `NOT_FOUND`. A body above 1 MiB answers `TOO_LARGE`. `read-versioned` is a read: every host, including
read-only hosts, answers it. Every OSS host validates v1 envelopes before any read: the `id` is at
most 64 bytes and `docId` must be one canonical bundle-relative id (no leading slash, backslash,
empty, `.` or `..` segments).

### `render-document`

The host reads the canonical document and serializes its body with the shared bounded Markdown
renderer (`@superbee/markdown-renderer/static` on every host). The returned `html` is inert
semantic markup: no scripts, event handlers, forms, controls, images or navigable anchors. Internal
concept links become passive elements carrying `data-aslite-doc-id`; delegate clicks on those
markers to your own selection logic and issue another `render-document`. Insert only the unmodified
`html`. `document.version` is the exact version rendered; after a matching `change` event, refetch
rather than treating old HTML as current. `bounded: true` means renderer safety limits truncated or
collapsed part of the input. A missing document answers `NOT_FOUND`.

### `edges`

The one graph primitive every edge-shaped question reduces to (the `queryEdges` atom CLI `link list`
is a face over). `params` accepts only `from`, `to` and `text`:

- `from` and `to` are each one exact nonblank concept id, a bundle-relative `prefix/` (trailing
  slash), or an array of 1 to 32 such strings (union within a facet; giving both facets ANDs them).
  Omit a facet for no restriction. An id matches only itself (`tasks/a` never matches `tasks/ab`
  or `tasks/a/b`); only a trailing slash makes a prefix. Empty or all-whitespace strings, empty
  arrays, blank or non-string entries, arrays above 32 entries, and a string that is not a
  canonical concept id or one followed by `/` (a `.` or `..` segment, an empty segment or leading
  `/`, a backslash, a control character) are malformed and answer `USAGE`. Every string is
  preserved byte-for-byte and may be at most 1024 UTF-8 bytes; duplicates count toward 32.
- `text` is one exact nonblank link-display string (never a substring or pattern), preserved
  byte-for-byte, at most 1024 UTF-8 bytes.

Backlinks are `edges({ to: docId })`; a container's contents are `edges({ from: itemId, text:
"contains" })`. Each row is exactly `{ from, to, text }`, and `count` is the number of rows.

- **Rows** are the links Core's link parser reads in each source body (`queryEdges` over
  `parseLinksFromDoc`): one row per authored occurrence, so a link written twice is two identical
  rows and a source linking to one target with different text yields a row for each. A link inside
  a code block or inline code counts. Self-links and links to documents that do not exist are rows.
  Images, external links and links to anything but a `.md` concept are not.
- **Order** is `from`, then `to`, then `text`, each by Unicode code point (the order of their UTF-8
  bytes), then authored order. Code point order differs from UTF-16 code unit order (plain `<` in
  JavaScript) only where a character above U+FFFF meets one from U+E000 to U+FFFF.
- **Cap:** more rows than `limits.edges` answers `TOO_LARGE` with no rows; a host never returns the
  first `limits.edges` rows as if they were all.

### `edges-page`

Check `hello.result.host.capabilities` for `edges-page` before calling `Bridge.edgesPage(params)`.
The operation-mapped host offers it only when the caller opts in with `edgePages: true` and
provides both `documents.edges.v1` (with paging and titles) and `documents.read.v1`.

Use the same selectors as `edges`. The reply carries one page in **source id then written order**
from `documents.edges.v1`, including duplicates. It may contain fewer than `limits.edges` rows
to fit the operation byte limit. Pass `next` unchanged as `after` with the same parameters until
`next` is absent. Pages read current data. Restart after an edit to include changes before the
cursor. A single row that cannot fit gives `TOO_LARGE`.

Optionally request `titles: "to"` or `titles: "from"`. The reply includes a `titles` object keyed
by id on the requested side of this page. Missing or untitled endpoints have no entry. Use
`Object.hasOwn(page.titles, id)` before reading a title because document ids can also be names
on the object prototype.

### `relationships`

Read one document's neighborhood in local browser and MCP Views. It uses the same read grant as
`edges`. The request is independent of the whole graph limits. Each page contains up to 30 rows
with `direction`, `documentId` (the neighbor), `label`, `labelKey` and `title` (or `null`).
The page omits self-links and missing or skipped endpoints, and groups repeated occurrences with
the same direction, neighbor and full label. Rows sort by direction (incoming first), then
neighbor ID in Unicode code point order, then the stable key for the full label. Display labels
and titles contain at most 256 UTF-16 code units.

Send the returned `cursor` unchanged with the same `docId` to continue. The absence of a cursor
ends the read. Each page sees current files; start again to include edits that moved before the
cursor. A missing subject gives `NOT_FOUND`. Use the `relationships` capability in `hello` to
discover whether the host offers this request. Local file reads reuse cached link facts on
recognized Linux filesystems and the verified APFS system data volume on macOS. Files on other
volumes are read from Markdown each time.

### `graph`

The whole-bundle projection for graph-shaped Views: every document head and every derived edge in
one reply, bounded by the two graph limits.

Request:

```json
{ "bridge": "v0", "id": "g1", "type": "graph", "includeBodies": true }
```

`includeBodies` is optional and must be a boolean when present. No other keys are admitted.

Reply (`type: "graph:result"`):

```json
{
  "okfVersion": "0.2",
  "documents": [
    { "id": "tasks/one", "version": "sha256:...", "frontmatter": { "type": "Task", "title": "One" }, "body": "..." }
  ],
  "relationships": [
    { "from": "tasks/one", "to": "tasks/two", "text": "two" }
  ],
  "counts": { "documents": 1, "relationships": 1 }
}
```

- `documents` is every concept document in the bundle, in id order. Each row carries `id`,
  `version` (the same content-addressed token `read` returns) and `frontmatter` projected with
  the same logical Kind fields `query` and `read` apply. `body` is present only when the request
  set `includeBodies: true` and the launch capability permits reads (`bundle-read` and
  `bundle-propose` do). A row never carries a `body` key otherwise. A row must not carry a body
  that a plain `read` would refuse: one document body above 1 MiB answers `TOO_LARGE` for the
  whole request, while the same graph without bodies stays answerable.
- `relationships` is the whole derived edge list, the same derivation and order as `edges` (which
  refuses above 1000 rows where `graph` answers up to 10000), in `from`, `to`, `text` code point
  order.
- `counts` reports the array lengths.
- `okfVersion` is the bundle's declared OKF edition, `0.1` when undeclared.

The OSS bridge answers no `model` and no `definitions`. A host that owns a model shape declares
the `graph.model` capability in `hello.host.capabilities` and adds those keys; a View must treat
them as absent unless that capability is declared.

Limits, declared as exported constants on `@superbee/view-runtime` and carried in
`hello.host.limits` by every host that runs the service:

| Constant | Value | `hello.host.limits` | Over the limit |
| --- | --- | --- | --- |
| `GRAPH_MAX_DOCUMENTS` | 1000 | `graphDocuments` | `TOO_LARGE` |
| `GRAPH_MAX_RELATIONSHIPS` | 10000 | `graphRelationships` | `TOO_LARGE` |
| `MAX_REPLY_BYTES` | 2 MiB | `replyBytes` | `TOO_LARGE` (the shared reply check every request passes through) |

The document limit is checked before the edge scan runs. Exactly the limit is answered; one more
is refused. The reply byte limit is what bounds `includeBodies` in practice: a head-only graph of
a bundle can fit while the same graph with bodies is refused.

Errors:

- `USAGE`: the envelope is not exactly the shape above. A host built before this request (one
  whose `hello` carries no `host` descriptor) answers `graph` with the same `USAGE` error and
  correlated id it gave every unknown v0 type; a host at this contract that does not offer `graph`
  leaves it out of `hello.host.capabilities` and answers `FORBIDDEN`. A View feature-detects
  `graph` by the descriptor first and by either reply code second.
- `FORBIDDEN`: the launch has no bundle-data access, the same gate every data-bearing request has,
  or the host does not offer `graph`.
- `TOO_LARGE`: one of the three limits above, or a document body above 1 MiB with `includeBodies`.
- `RUNTIME`, `REVOKED`: as for every other request.

Cost: `graph` scans document heads and calls `queryEdges` for relationships. Local filesystem
bundles reuse the relationship index for edges. With `includeBodies`, the request also reads each
document so that a row's body and version come from one read. The host keeps no cache on a View's
behalf. Portal's
`createPublicationBridge` answers `graph` through the shared service with no publication-specific
code.

### `subscribe` and `change`

`subscribe` answers `{ ok: true }`. Afterwards the host may push
`{ bridge: "v0", type: "change", event: { changes: [{ id, version }], removed: [id] } }`.

A host that declares `subscribe-deltas` pushes real deltas: `changes` names heads whose version
differs from the last delivery and `removed` names deleted ids. A host without `subscribe-deltas`
acknowledges `subscribe` and may push `change` with empty arrays; that means "re-query". In both
cases `change` is a signal, never full state: refetch with `query` and never trust it alone. The
reference client's `Bridge.watch` treats every `change` as a refresh trigger, so a View written
with it behaves correctly on both kinds of host.

The OSS web shell sends the server's watcher deltas to subscribed Views. The local MCP workspace
polls for current IDs and versions and retries a pending delta until the host acknowledges its
generation. Each polling subscription retains one snapshot of up to 8 MiB of UTF-8 JSON, ordered
by ID. If the initial snapshot is too large, `subscribe` returns `TOO_LARGE`. Keep the initial read
available and tell the reader to refresh manually. If a later snapshot exceeds that budget, or a
delta exceeds 100 changes, 100 removals or 256 KiB, the host receives `reload-required`.

A host without `subscribe-deltas` may nudge only on coarse events; the hosted web app, for example,
nudges when its page becomes visible again, not when a document is edited. A recent-changes View
built on `order: "newest"` should therefore re-query on every `change` and not assume an edit made
elsewhere will arrive while it stays open.

### `host` (reserved extension request)

`{ bridge: "v0", type: "host", id, capability, input? }` invokes one host extension. `capability`
is a name from the registry below (lowercase, dot or hyphen separated, at most 128 bytes); `input`,
when present, is a plain object; the whole request is at most 64 KiB. A host answers
`{ capability, output }` when it has a handler for that capability and `FORBIDDEN` otherwise. A
registered handler is always listed in `hello.host.capabilities`, so a View calls `host` only for a
capability it saw in `hello`. Extensions require a bundle-data grant; a `none` View is refused,
except for a capability whose registry row says it touches no bundle data, which a host may answer
for any launch it admits.

No host adds a View-facing request type outside this document. A host-specific feature is a
`host` capability with its input and output shape recorded in the registry below.

### `open-page`

`{ bridge: "v0", type: "open-page", pageId, id? }` asks the shell to open another registered View.
It is the sole capability-independent request: `access: none` Views may send it. The host accepts
only a `views-registry/...` (or legacy-location `pages-registry/...`) concept id, verifies that it
resolves to a `type: View` document with a safe entry, and mounts the target with its own sandbox
and grant. No target bytes are returned. On success nothing is replied and the source frame may
unload immediately, so the client sends it fire-and-forget. A host that validates targets answers
`NOT_FOUND` for an unusable id; a host that does not navigate answers `FORBIDDEN`. Either reply
carries the request `id` when one was sent. The OSS MCP app consumes the source launch before
resolving the target, so a View running there should send `open-page` last.

### `action.propose`

`{ bridge: "v1", type: "action.propose", requestId, action: { kind: "document.set-field", docId,
field, value, expectedVersion } }` proposes changing one declared scalar field on one governed
document. The whole message is at most 8 KiB; `field` at most 128 bytes; `value` a string of at
most 4 KiB, a finite number or a boolean. An admitted host with a
`bundle-propose` View and a trusted actor performs it: the shell re-reads the registry, exact entry
version, target document and Kind, shows canonical before and after values outside the frame, and
commits only after the human chooses Apply. The reply is `{ bridge: "v1", requestId, type: "action.result", result: { status,
... } }` with `status` one of `prepared`, `committed`, `unchanged`, `cancelled`, `conflict`,
`revoked`, `expired`, `rejected` or `failed`. A host that performs no writes, and the bridge
service itself when a proposal reaches it, answers `{ bridge: "v1", id: requestId, type: "error",
error: { code: "FORBIDDEN" } }`.

The cross-host action contract is explicitly advertised by `hello.actionProtocol: "v1"`,
`grant: "propose"`, and `actions`, a list of supported action kinds. Consumers require all three;
neither `host.kind` nor `mode` grants write authority. Existing pinned OSS consumers may retain
their legacy scalar negotiation, but a hosted adapter without this marker is not action-capable.
The host advertises only admitted operations with trusted confirmation available. Hosting or
installing a View does not itself enable writes. The MCP App remains scalar-only.

In `@superbee/view-host`, `action-bridge.ts` owns message parsing and `action-preparation.ts` owns
pure proposal policy and confirmation values, delegating candidate construction and validation to
core. Local and hosted
adapters must consume that source, not recreate its policy. A pinned generated copy carries exact
source identity and a byte-agreement check until it can consume a released package. The shared
conformance vectors run against each adapter's installed core. Hosts separately own authenticated
identity or local actor selection, admission, confirmation lifetime, permission rechecks, and CAS.

After dispatch, a lost acknowledgement is an unknown outcome, never cancellation or proof that
nothing was written. A host may return `status: "failed", writeState: "unknown"`; consumers lock
further proposals until authoritative recovery and never blindly replay. A successful receipt
binds `action`, `docId`, `field`, `version`, `changed`, and `confirmed` to the actual result.

## Capability registry

Names a host may list in `hello.host.capabilities`. `BRIDGE_HOST_CAPABILITIES` in
`@superbee/view-host/view-requests` (re-exported by `@superbee/view-runtime`) exports the same names.

| name | means | input and output |
| --- | --- | --- |
| `query.kind-projection` | `query`, `read` and `read-versioned` rows carry logical Kind fields beside raw coordinates | none (a query feature) |
| `query.field-or` | `field` honors comma-separated OR values | none; a host without it refuses a `field` with more than one value with `USAGE` |
| `query.open` | `open: true` drops Kind-declared terminal rows | none; a host without it refuses `open: true` with `USAGE` |
| `query.count` | `count` is the total matched before the cap | none |
| `query.newest` | `query` accepts `order: "id" \| "newest"` (newest meaningful change first, then id in code-unit order) | none; a host without it refuses `order` with `USAGE` like any unknown key |
| `edges-page` | reads a page of link occurrences with optional endpoint titles | see `edges-page` |
| `edges` | the `edges` request is answered | none |
| `render-document` | the `render-document` request is answered | none |
| `open-page` | `open-page` navigates the shell | none |
| `subscribe-deltas` | `change` events carry real deltas | none |
| `graph` | the `graph` request is answered, bounded by `limits.graphDocuments` and `limits.graphRelationships` | none (a request); declared by every OSS host |
| `relationships` | the `relationships` request is answered, with up to 30 neighbors per page | none (a request); declared by local browser and MCP hosts |
| `graph.model` | `graph` also returns `model` and `definitions` | reserved; no OSS host declares it until the model shape has an owner |
| `record.open` | the host opens its own reader for one document | `host` input `{ documentId }`; output `{ opened: true }`; `NOT_FOUND` for a missing document |
| `frame.resize` | the host sizes the View's frame to the reported document height, bounded by `host.frame.maxHeight` | `host` input exactly `{ height }` (a finite CSS pixel count, at least 0; no other keys); output `{ height }` as applied after the host's floor, `maxHeight` and damping (see `host.frame`); `USAGE` for any other input. Answered at once; touches no bundle data, so a host may answer it for any launch it admits. Declared only with `host.frame` |

Request-side query features are refused, never ignored. A host without `query.newest`,
`query.field-or` or `query.open` refuses the param that needs it (`order`, a multi-value `field`,
`open: true`) with `USAGE` and answers every other query. Two reply-side features cannot be
refused, because no request names them: without `query.kind-projection` rows carry only raw
frontmatter (no logical fields such as `progress_status`), and without `query.count` `count` is
the rows returned. A View reads `hello` for those two. A host without `edges`, `graph`,
`relationships` or `render-document` answers those requests with `FORBIDDEN`.

## Conformance levels

A host states which query features it honors by listing the five `query.*` capabilities, and its
default and maximum limit through `limits.query`. OSS declares all five with a maximum of 500 rows
and `0` or absence meaning 500. Every OSS host answers `query`, `read`, `read-versioned`,
`render-document` and `edges` through `@superbee/view-host/view-requests`, by running the shared
operations (`documents.query.v1`, `documents.read.v1`, `documents.edges.v1`), reading `query` a page
at a time (see `query`) and `edges` as one page; a host that declares `query.kind-projection` takes
the Kinds it projects from `bundles.model.v1`, and on a bundle that operation does not read (an
unknown OKF edition, or a root `index.md` that does not parse) rows carry raw frontmatter. The
browser host answers `relationships` and `graph` through the same module from
`documents.relationships.v1` and `bundles.graph.v1`. The laptop shell answers four requests on the
engine, because their operations would change what Views get today: `graph` (`bundles.graph.v1`
refuses a bundle with an unparsable document, where the laptop answers the rest with `skipped`),
`relationships` (the operation's rows have no `labelKey` and list outgoing first), `subscribe` and
`open-page`. A host may declare a subset and refuses what it leaves out (see
above); the conformance fixture View judges each row against the declaration, so a host that
declares a feature it does not honor, or ignores one it does not declare, fails a row.

`@superbee/view-host` (Workspace Next) declares `query.count`, `query.field-or`, `query.newest` and
`query.open` wherever its page offers `documents.query.v1`, with `limits.query` 500. Its rows carry
raw frontmatter, so it does not declare `query.kind-projection`; a `progress_status` filter still
works, because the operation resolves it.

| feature | OSS web | OSS MCP | publication (Portal) | hosted (declared in its own repository) |
| --- | --- | --- | --- | --- |
| `query.kind-projection` | yes | yes | yes | its `hello` says |
| `query.field-or` | yes | yes | yes | its `hello` says |
| `query.open` | yes | yes | yes | its `hello` says |
| `query.count` | yes | yes | yes | its `hello` says |
| `query.newest` | yes | yes | yes | its `hello` says |
| `limits.query` | 500 | 500 | 500 | its `hello` says |
| `edges-page` | yes | yes | yes | its `hello` says |
| `edges` | yes | yes | yes | its `hello` says |
| `graph` | yes, without `model` | yes, without `model` | yes, through the shared service | its `hello` says |
| `relationships` | yes | yes | no | its `hello` says |
| `graph.model` | no | no | no | its `hello` says |
| `render-document` | yes | yes | yes, pre-rendered from the snapshot | its `hello` says |
| `open-page` | yes | yes, consumes the source launch | yes when the embedding client navigates | its `hello` says |
| `subscribe-deltas` | yes | yes | no; `subscribe` is acknowledged, nothing is pushed | its `hello` says |
| `grant: "propose"` | with `bundle-propose` and an actor | with `bundle-propose` and an actor | no | its explicit action contract says |

## Errors

Every error reply is `{ bridge, id, type: "error", error: { code, message } }`. `message` is
human-readable and never carries storage diagnostics or paths. What each code means to a View
author, host by host:

| code | meaning | OSS web and MCP | publication (Portal) | hosted |
| --- | --- | --- | --- | --- |
| `USAGE` | the request is malformed: wrong keys, bounds or value shapes, or a query feature the host does not declare | before any bundle work; `id` echoed only when it was a bounded string | same | before any operation runs, and `invalid_input` from the parent |
| `FORBIDDEN` | not offered here: no grant, an unknown launch, a write on a read-only host, a request type or capability the host does not offer | `access: none` data requests; unknown or expired launch; unsupported types | every write; unsupported types; undeclared extensions | `unsupported_operation`; anything outside the slot allowlist |
| `REVOKED` | the View changed while the request ran; reload | entry bytes or registration changed mid-request | never (immutable snapshot) | `denied` from the parent (grant lost, binding changed) |
| `TOO_LARGE` | the answer exceeded a declared limit; narrow the request (never a cut answer) | reply above `limits.replyBytes`, body above 1 MiB, edges above `limits.edges`, a graph above `limits.graphDocuments` or `limits.graphRelationships`; a `query` page of `documents.query.v1` above 512 KiB, or a `read` above `documents.read.v1`'s 1 MiB answer | same | size errors from the parent |
| `RUNTIME` | the host failed; retry later or show "unavailable" | storage or renderer failure, or stored content an operation cannot read (`validation_failed`) | same | `unavailable` or `validation_failed` from the parent |
| `NOT_FOUND` | the named document or View target does not exist | `read`, `read-versioned`, `render-document`, `relationships`, `open-page` | same | `document_not_found`; `record.open` on a missing document |

Legacy note: the MCP frame answers an `UNSUPPORTED` error locally when its host tool call fails; a
View treats any unlisted code like `RUNTIME`.

## Trust model

Approving a View means approving its exact bytes and declared `access`; changed bytes or expanded
access ask again. The View never receives a credential, session token or data endpoint. In the OSS
web shell the View frame makes no network request of its own: the shell fetches the entry bytes
once from `/__page/<nonce>` (short-lived, single-use, session-gated), checks their SHA-256 against
the approved content version, and posts them to a static View host (`/__ui/view-host`), which
mounts them as a `blob:` URL in a `sandbox="allow-scripts"` child and revokes the URL after load.
The host is opaque by its own response policy (`sandbox allow-scripts` plus the View CSP, which the
blob child inherits; the View CSP includes `worker-src 'none'`) and relays enveloped messages only
between the shell and that child, so `window.parent` for the View is the host. The host guards its
own framing with `X-Frame-Options: SAMEORIGIN` rather than `frame-ancestors`, which the child would
inherit and which its opaque ancestor could never satisfy. The shell refuses to deliver bytes to a
host whose messages do not come from an opaque origin. This keeps Views working in browsers that
refuse every request from an opaque-origin frame.

Two consequences for View authors: the View's own HTML has no network URL and its blob URL is
revoked once it loads, so a View that reloads or re-navigates its own frame ends up blank — re-query
through the bridge instead. And the child's `load` event, which the host reports to the shell, also
fires when a browser refuses the blob navigation; the host reports a refusal it can observe (a
violation of its own policy) as a failure, but a quiet View rendered blank by a refusal the host
cannot see is not distinguishable from one that loaded. The shell forwards every bridge request to
`POST /__ui/views/bridge` with an opaque launch id; the launch is re-resolved before and after each
request, and a change between the two answers `REVOKED`. Hosts with their own approval model (slot
pins, artifact digests) enforce the same rule at their seam. The delivery receipt the shell checks
after the child loads proves the server handed the launch's bytes to the shell — not that the View
rendered, and not authorization.

Startup messages are optional: a View may stay quiet until human input and never has to send
`hello` to prove it loaded.

## Limits

| limit | OSS value | declared in |
| --- | --- | --- |
| request `id` | 128 bytes | fixed |
| `docId` | 512 bytes, canonical | fixed |
| `query` rows | 500 (`newest`: 100) | `limits.query` |
| `edges` rows | 1000 | `limits.edges` |
| `graph` documents | 1000 | `limits.graphDocuments` |
| `graph` relationships | 10000 | `limits.graphRelationships` |
| document body | 1 MiB | fixed |
| any reply | 2 MiB | `limits.replyBytes` |
| `host` request | 64 KiB | fixed |
| `action.propose` message | 8 KiB | fixed |
| `change` delta | 100 rows, 256 KiB | fixed |
| polling subscription snapshot | 8 MiB of IDs and versions | per subscription |

## Reference client

The canonical copy. The bundle-installed authoring reference and the conformance fixture embed it
byte-for-byte; `packages/view-runtime/test/conformance.test.mjs` pins that agreement, and
`packages/cli/test/page-watch-helper.test.ts` pins the `watch` implementation across the shipped
example Views.

```js
(function () {
  var PROTO = "v0", ACTION_PROTO = "v1", seq = 0, pending = {}, subs = [];
  function send(type, extra, proto) {
    return new Promise(function (resolve, reject) {
      var id = String(++seq);
      pending[id] = { resolve: resolve, reject: reject };
      var msg = { bridge: proto || PROTO, id: id, type: type };
      if (extra) for (var k in extra) msg[k] = extra[k];
      parent.postMessage(msg, "*"); // parent origin is opaque to us; the shell validates by source
    });
  }
  // A shell action, deliberately separate from send(): the source frame may unload immediately,
  // so openPage is void/fire-and-forget and must not be awaited.
  function openPage(pageId) {
    parent.postMessage({ bridge: PROTO, type: "open-page", pageId: pageId }, "*");
  }
  function watch(refresh) {
    if (typeof refresh !== "function") return Promise.reject(new TypeError("Bridge.watch requires a refresh function"));
    var active = true, ready = false, running = false, queued = [];
    function schedule(initial) {
      running = true;
      var batch = queued.splice(0);
      return Promise.resolve().then(function () { return refresh(batch); }).then(function (value) {
        running = false;
        if (queued.length) void schedule(false);
        return value;
      }, function (err) {
        running = false;
        if (queued.length) void schedule(false);
        if (initial) throw err;
        console.error("Bridge.watch refresh failed", err);
      });
    }
    function onChange(event) {
      if (!active) return;
      queued.push(event);
      if (ready && !running) void schedule(false);
    }
    return window.Bridge.subscribe(onChange).then(function () {
      ready = true;
      return schedule(true);
    }, function (err) {
      active = false;
      throw err;
    });
  }
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return; // only trust the shell
    var m = e.data;
    if (!m || (m.bridge !== PROTO && m.bridge !== ACTION_PROTO)) return;
    if (m.type === "change") { subs.forEach(function (cb) { cb(m.event); }); return; }
    var p = pending[m.id];
    if (!p) return;
    delete pending[m.id];
    if (m.type === "error") {
      var err = new Error((m.error && m.error.message) || "bridge error");
      err.code = m.error && m.error.code; // one of USAGE, FORBIDDEN, REVOKED, TOO_LARGE, RUNTIME, NOT_FOUND
      p.reject(err);
    } else p.resolve(m.result);
  });
  window.Bridge = {
    hello: function () { return send("hello"); },
    query: function (params) { return send("query", { params: params }); },
    read: function (docId) { return send("read", { docId: docId }); },
    readVersioned: function (docId) { return send("read-versioned", { docId: docId }, ACTION_PROTO); },
    renderDocument: function (docId) { return send("render-document", { docId: docId }); },
    edges: function (params) { return send("edges", { params: params }); },
    edgesPage: function (params) { return send("edges-page", { params: params }); },
    graph: function (includeBodies) { return send("graph", includeBodies === undefined ? undefined : { includeBodies: includeBodies === true }); },
    host: function (capability, input) {
      return send("host", input === undefined ? { capability: capability } : { capability: capability, input: input });
    },
    openPage: openPage,
    subscribe: function (cb) { subs.push(cb); return send("subscribe"); },
    watch: watch
  };
})();
```

For live data prefer `Bridge.watch(refresh)` over assembling the startup sequence yourself. It
subscribes before the first snapshot, passes an ordered batch of raw `change` payloads to each
refresh, never overlaps refresh calls, coalesces events arriving during a refresh into one
follow-up batch, and does not retry on a timer. Its returned Promise covers subscription plus the
first refresh, so handle it to surface startup failures.

## Conformance fixture

`examples/views/conformance/` holds a registry document (`views-registry/conformance`) and one
self-contained entry (`views/conformance.html`) that embeds the client above and sends, in order,
`hello`, `query`, `query-newest` (a `query` with `order: "newest"`, skipped unless the host declares
`query.newest`), `read`, `read-versioned`, `edges`, `graph`, `render-document`, `subscribe`,
`host` (an undeclared capability, expecting `FORBIDDEN`), `action.propose`, `burst` (12 `read`
requests in flight at once), then the revision 5, 6 and 7 rows, and last `open-page` (a registry id
that must not exist). A host may cap in-flight requests, but it must queue or refuse the excess
with an error reply, never drop it, so the `burst` row expects all 12 results.

The rows added in revisions 5 and 6 are judged against the host's own `hello`. Each needs the
bundle described under "Running it on another host"; "matched" below is `count` on a host with
`query.count` and the rows of a `limit: 0` reply otherwise.

- `relationships` for the first document: answered when declared, `FORBIDDEN` otherwise;
- `query-over-limit`, a `query` with `limit` one above `limits.query`: `USAGE` on every host;
- `query-field-or`, `field: "type=conformance-missing-type,<first document's type>"`: when
  `query.field-or` is declared, at least one row, every row of that type, and as many matched as
  `type: <that type>`; the missing value comes first, so honoring only the first value finds
  nothing, and dropping `field` returns rows of the bundle's other type. `USAGE` otherwise;
- `query-open`, `open: true`: when `query.open` is declared, fewer matched than the plain query,
  because the bundle holds a terminal document. `USAGE` otherwise;
- `query-more` (revision 6), `limit: 1`: one row and `more: true` on every host, since the bundle
  holds at least two documents; with `query.count`, `count` above 1;
- `read-missing` and `read-versioned-missing` of `docs/conformance-missing-document`: `NOT_FOUND`
  on every host.

The revision 7 rows hold `edges` to the rules above over the fixed `edges/` documents in the
expected table's `edgeDocuments`. Each is skipped when the host does not declare `edges`; otherwise
an answer must equal the listed rows exactly, in order, each row exactly `{ from, to, text }` with
`count` equal to the rows:

- `edges-from`, `from: ["edges/a", "edges/b"]`: nine rows, including two occurrences of one link, a
  self-link, a link to a missing document, a link inside a code block, and `edges/U+E000` before
  the astral `edges/U+1F41D`; no row from `edges/ab`;
- `edges-from-text`, `from: "edges/a", text: "beta"`: the two `beta` rows, not `Beta`;
- `edges-to`, `to: "edges/b"`: six rows from `edges/a`, `edges/ab` and `edges/sub/c`;
- `edges-prefix-union`, `from: ["edges/sub/", "edges/b"]`: one row each;
- `edges-dangling`, `to: "edges/missing"`: the one link to a document that does not exist;
- `edges-from-list-limit`: `from` with 32 ids answers the rows of `edges/a`; 33 ids answer `USAGE`;
- `edges-invalid-selector`, `from: "edges/../a"`: `USAGE`;
- `edges-too-large`, `text: "conformance-bulk"`: 1005 links, so `TOO_LARGE` on a host whose
  `limits.edges` is below 1005.

A host that ignores a filter, matches an id as a prefix, drops or merges occurrences, self-links,
dangling links or links in code, orders by code units, cuts a large answer or answers a malformed
selector fails at least one of these rows; `conformance.test.mjs` proves each case.

It renders one table row per request with the request name, a status (`answered`, `refused`,
`sent`, `skipped` or `failed`) and a one-line summary, and exposes the same rows on
`window.__conformance` for harnesses. The View names its revision in
`<meta name="superbee-conformance-revision">`. `packages/view-runtime/test/fixtures/view-conformance-expected.json`
lists every row in order with the status it must have when the host declares the row's capability
and when it does not; no row may be `failed`. `packages/view-runtime/test/conformance.test.mjs`
runs the entry against the OSS service over fixture bundles, with full and reduced declarations,
and holds every run to that table.

### Running it on another host

Another host runs the same bytes and the same table, mirrored from this repository at a pinned
commit, the way the hosted sync fixtures are mirrored in the other direction:

1. Copy, byte for byte, `examples/views/conformance/views/conformance.html`,
   `examples/views/conformance/views-registry/conformance.md` and
   `packages/view-runtime/test/fixtures/view-conformance-expected.json` from one commit on `main`.
2. Record that commit's full SHA beside the copies, and check in CI that the copies equal the files
   at the pinned commit and that the pin never moves back.
3. Install the View as `views-registry/conformance` with `access: bundle-read` over a bundle that
   holds, as documents `query` returns:
   - at least two and at most `limits.query` documents;
   - a first document by id with a nonempty `type` without a comma, and one document of another
     `type`;
   - a Kind declaring `fields.terminal` for one type, and at least one document of that type whose
     value is in the terminal set;
   - the table's `edgeDocuments`, each with its frontmatter and its `body` written `repeat` times
     (once when absent), and no other document with an id under `edges/`, linking to one, or using
     the link text `conformance-bulk`;
   - `limits.edges` below 1005.

   The table's `bundle` field repeats these. `conventions/doc`, `docs/alpha`, `docs/beta` and a
   closed `docs/gamma` in `conformance.test.mjs`, with the `edgeDocuments`, are one such bundle.
4. Run it in the host's own frame, wait for `window.__conformance.done`, and assert `revision` and
   each row against the table for the capabilities the host's `hello` declared.

To take a new revision, bump the pin to a later commit and copy the three files again.

## Versioning

`bridge: "v0"` and `"v1"` name wire envelopes, not a semantic version. Additions in this document
are compatible with every existing v0 View: new reply fields (`host`), new request types (`graph`,
`host`), new optional request params behind a capability (`order`) and new error semantics for
requests that were never valid before. Refusing an undeclared query feature with `USAGE` changes
an answer only on a host that never honored that feature. Answering `NOT_FOUND` instead of
`RUNTIME` for a `read` or `read-versioned` of a missing document narrows the code of an existing
error reply; older hosts answer `RUNTIME`, so a View that must run on them treats `RUNTIME` from
`read` as possibly missing. Likewise an `edges` selector that is not a canonical id answers `USAGE`
where older OSS hosts answered `RUNTIME`, and `edges` and `graph` rows sort by code points where
older OSS hosts sorted by UTF-16 code units; the two orders differ only where a character above
U+FFFF meets one from U+E000 to U+FFFF. A change that alters an existing reply
or request shape needs a new envelope value and a change here first.

### Body proposals

A host may advertise `document.set-body` through the explicit action contract above when the
launch has admitted proposal access. A consumer requires that advertisement before offering body
saves. The OSS directory host advertises it; the MCP App does not. Hosted activation additionally
requires its own authenticated operation admission and qualified implementation.

The new action uses the same v1 confirmation envelope with
`{ kind: "document.set-body", docId, field: "body", value, expectedVersion }`.
`value` is the complete replacement Markdown body, at most 64 KiB of UTF-8. The existing
body must also fit that limit so the trusted confirmation can show all before/after text.
Body envelopes allow up to 512 KiB of JSON to accommodate escaping; scalar and other v1
messages retain their 8 KiB limit. The local action HTTP transport is bounded to 512 KiB.

The host renders before/after text literally, never as executable markup. It uses the
same named actor, launch, target-version, edition, Kind-version and one-use confirmation
checks as scalar actions, and commits through core's strict document mutation service.
Only the body is assigned; core owns normal metadata changes. Existing concept cross-links
must remain present with their relation text; relationship changes use canonical link tools.
No partial body, automatic merge or retry is implied. A cancellation is not a save;
a missing or failed receipt requires inspection before a new proposal.

### Atomic document updates

A host implementing the shared action contract may additionally advertise `document.update`. It accepts the exact action
shape `{kind:"document.update", docId, field:"document", value:{fields,body}, expectedVersion}`.
`fields` contains one to eight distinct declared scalar fields, each within the existing
scalar action bounds; aliases resolving to the same storage key are refused. Shell-managed
and collection fields remain unavailable. `body` has the same 64 KiB UTF-8 limit and
cross-link preservation rule as `document.set-body`.

The trusted confirmation shows all requested fields and the full body before/after as
literal JSON text. Field mapping uses canonical core operations. Kind validation and one
expected-version mutation govern the entire update: cancellation, invalid input, conflict
or revocation cannot leave only some fields committed. Existing View, Kind, edition, TTL,
one-use confirmation and actor checks apply. MCP remains scalar-only. Hosted identities and
permissions come from the trusted authenticated host, never from the View proposal. Protocol
compatibility is not evidence that a particular hosted installation has been activated.
