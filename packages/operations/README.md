# @superbee/operations

Superbee operations, each defined once: its id, input and answer schemas, refusal codes, size
limits, and the code that runs it. Every door that offers an operation (a CLI, an MCP server, the
View bridge, a hosted service) calls the same code, so callers get the same answer everywhere.

- `@superbee/core` is the engine: files, Kinds, links, validation.
- `@superbee/operations` runs on top of Core, over ports a door hands in: a `store`, and for some
  reads one narrow port more.
- Doors handle transport and decide who is calling and what they may touch.
- This package never decides who is allowed; the door does that before it calls an operation.

## Operations

| Operation | Answers | Ports |
|---|---|---|
| `documents.read.v1` (`documentsRead`) | One whole document and its version | `store` |
| `documents.query.v1` (`documentsQuery`) | Document heads matching exact filters and Core's selection options (`fieldsAnyOf`, `open`), at most 100, or only their `count` | `store` (the edition is read from the bundle's root) |
| `bundles.model.v1` (`bundlesModel`) | The bundle's declared Kinds and relationships | `store` |
| `documents.search.v1` (`documentsSearch`) | Ranked hits with excerpts | `search` (Core's `SearchSource`), optional `searchScope` |
| `documents.edges.v1` (`documentsEdges`) | Link rows matching selectors | `edges`, an edge source (`@superbee/core/edges`): Core's in-memory one, the local index, or a door's own link index behind the same interface |
| `bundles.folder.v1` (`bundlesFolder`) | One page of a folder's children | `listFolder`, a folder listing |
| `documents.history.v1` (`documentsHistory`) | One page of a document's versions | `history`, a paged history |
| `bundles.graph.v1` (`bundlesGraph`) | Every document head, the declared model and every link, in one bounded read | `store`, and `listDocumentIds` or `readIndexedGraph`; optional `validateSnapshot`, `graphCache`, `bundleId` |
| `documents.relationships.v1` (`documentsRelationships`) | One page of a document's direct incoming and outgoing links | the graph's ports, or `readRelationshipPage` (a relationship index) with `bundleId` |
| `bundles.inspect.v1` (`bundlesInspect`) | The bundle's description, the tools the caller may use, its store's capabilities | `describeBundle`, `offeredTools`, `capabilities` |
| `bundles.list.v1` (`bundlesListContract`) | The bundles a connection can reach: contract only, for a door to parse and seal with | none |
| `documents.create.v1` (`documentsCreate`) | Creates one new document, never overwriting; a refusal says whether anything was saved | `store`, optional `actor`, `producer`, `kinds`, `clock`, `authoredTimestamp`, `onSaved` and `rules` |
| `documents.update.v1` (`documentsUpdate`) | Changes fields, one passage or the body of a document at the version read, or applies one field action; keeps every link unless the door allows otherwise | `store`, optional `actor`, `producer`, `kinds`, `clock`, `authoredTimestamp`, `onSaved`, `checkCandidate`, `links`, `allowTruncatedBody`, `allowTypeChange`, `keepLegacyTimestamp` and `rules` |
| `documents.replace.v1` (`documentsReplace`) | Replaces a document's whole authored frontmatter and body at the version read | as update, and `managed` |
| `documents.verify.v1` (`documentsVerify`) | Records that the door's `actor` verified a document (OKF 0.2, 0.3): appends `{ by, at }` to `verified` at the version read, and answers the trust tier | `store`, `actor` (the verifier), optional `producer`, `kinds`, `clock` (the instant recorded), `onSaved` and `checkCandidate` |
| `documents.delete.v1` (`documentsDelete`) | Removes a document at the version read, and names the removal | `store`, `deleteDocument`, the removal |
| `recipes.preview-evolution.v1` (`recipesPreviewEvolution`) | The plan to upgrade what a recipe installed, and its token | `store`, `recipeSources` |
| `recipes.apply-evolution.v1` (`recipesApplyEvolution`) | Applies exactly a previewed plan; a refusal says what was written | `store`, `recipeSources`, optional `actor` |
| `recipes.preview-install.v1` (`recipesPreviewInstall`) | The documents a recipe would create, what blocks them, and the plan's token | `store`, `recipeSources`, optional `editions`, `connectors`, `views`, `setLimits`, `readTargets`, `checkDefinitions`, `commitSet` (its presence) and `mayApply`; for a door that installs as Core does on its own, `existing: "keep"`, `missingKinds: "allow"` and `onInstalled` (Core's result when nothing is to be created) |
| `recipes.apply-install.v1` (`recipesApplyInstall`) | Creates exactly a previewed plan's documents with Core's installer; a refusal says what was written | `store`, `recipeSources`, the preview's optional ports (`commitSet` among them; `onInstalled` gets Core's whole install result) and optional `actor` |

The optional write ports are the door's to set, never input keys:

- `onSaved(saved)` receives what the write saved in full (the document, the stored one it replaced,
  Core's warnings with their messages, a field action's whole scope, the edition). The answer never
  carries more for it.
- `authoredTimestamp` lets the caller send the legacy `timestamp` field, in a form the bundle's
  OKF edition reads (OKF 0.3, which keeps no legacy clock, keeps it as sent).
- `links` is what an update or replace may do to a link: `keep` it (the default), `relabel` it
  (change its text, keep its target) or `replace` it (drop or relabel it).
- `allowTruncatedBody` lets it save a body that looks like a truncated preview.
- `allowTypeChange` lets it change the type, checked strictly under the new Kind; the type is never
  removed. Off, a type change is refused.
- `keepLegacyTimestamp` keeps an OKF 0.1 document's stored `timestamp` as stored, usable or not,
  instead of moving it to the write's instant.
- `managed` (replace) says who decides the managed frontmatter: `keep` the stored values (the
  default), or `core`, for a door whose caller replaces a document whole with only what it
  authors: Core decides them as its whole overwrite does, at the version read. A stored managed
  field Core does not restamp (`verified` on OKF 0.1, `actor` on 0.2) is then gone, and a resend
  that differs only in what Core stamps or attributes changes nothing. OKF 0.3 keeps them.

- `rules` names Core's rules the write runs beyond its own. None runs unless named, since a door
  may have its own check that answers first (the hosted service proves a Convention change itself,
  and its sync pushes `docs/bundle` and `docs/dependencies` as ordinary documents). The local
  ports run `LOCAL_WRITE_RULES`: `convention_schema`, `bundle_id` and `dependencies`.
  - `convention_overwrite` (replace): a Kind's Convention is never replaced whole, for a door whose
    caller cannot send its schema (`doc write`).
  - `convention_schema` (create, update, replace): a Convention keeps its type, `governs` and
    `fields`, which change through `kinds.change-field.v1`, and a new Convention never governs a
    type a stored one governs (case, spacing, hyphens and underscores ignored); its title, body,
    links and other settings may change.
  - `body_would_blank` (replace): an empty body never blanks a stored one, for a door whose empty
    body means its caller gave none.
  - `bundle_id` (update, replace): `docs/bundle` keeps its declared `bundle_id`.
  - `dependencies` (create, update, replace): `docs/dependencies` gains no problem Core's parser
    drops.

  A rule's refusal is `invalid_input`, nothing saved, with its own fixed message
  (`WRITE_RULE_MESSAGES`, or what a dependency entry needs) saying what to do instead, the same
  text as an input issue at the field, and Core's typed error as its `cause`.

A refusal of a new id (reserved, not canonical, or colliding with a stored path under another
spelling) carries Core's error for it as its `cause`, which names the spelling to use; a door in
the same process may say it. It never reaches the answer.

`checkCandidate(stored, candidate)` is a door's own check of an update or replace: it sees the
candidate the write would save, before the Kind check, and refuses by throwing an
`OperationRefusal`, answered with `writeState: "not_applied"`.

## Install

```sh
npm install @superbee/operations @superbee/core zod
```

`@superbee/core` and `zod` are peer dependencies, so your app and this package share one copy of
each. See `peerDependencies` in `package.json` for the supported ranges.

## Example: run `documents.read.v1` over a store

```ts
import { MemoryBackend } from "@superbee/core/memory-backend";
import { documentsRead, runOperation } from "@superbee/operations";

const store = new MemoryBackend();
await store.write("notes/one", { id: "notes/one", frontmatter: { type: "Note" }, body: "Hello\n" });

const answer = await runOperation(
  documentsRead,
  { documentId: "notes/one" },
  { store },
  {
    requestId: "request-1",
    now: new Date(),
    deadline: new Date(Date.now() + 30_000),
    signal: new AbortController().signal,
  },
);
// { ok: true, operationId: "documents.read.v1", data: { document: {...}, version: "sha256:..." } }
// or { ok: false, operationId: "documents.read.v1", error: { code, message, retryable } }
```

Any Core `StorageBackend` works as the store. `runOperation` never throws: a refusal comes back
as an `ok: false` answer.

`@superbee/operations/contracts` exports the contracts and schemas without engine code, for
clients that only validate or advertise operations.

`@superbee/operations/tools` says how each operation is offered as an agent tool: one row per
operation (`OPERATION_TOOLS`, `operationTool(id)`) with its tool name, title, description and MCP
annotations. It is contracts only too, so a hosted service and a local MCP server take the same
words from one place. Each door still chooses which rows it offers.

`@superbee/operations/local` builds every port above from Core over one store (`localPorts(store)`)
for a door over a local folder of Markdown, and lists the operations they answer
(`localOperations`). It is Node only and reads the documents it needs on each call.

## More

The layers, boundary rules and run steps are described in
[docs/architecture/operations.md](https://github.com/Holaxis-ai/superbee/blob/main/docs/architecture/operations.md).
