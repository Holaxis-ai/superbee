# @superbee/operations

Superbee operations, each defined once: its id, input and answer schemas, refusal codes, size
limits, and the code that runs it. Every door that offers an operation (a CLI, an MCP server, the
View bridge, a hosted service) calls the same code, so callers get the same answer everywhere.

- `@superbee/core` is the engine: files, Kinds, links, validation.
- `@superbee/operations` runs on top of Core, over ports a door hands in: a `store`, and for some
  reads one narrow port more.
- Doors handle transport and decide who is calling and what they may touch.
- This package never decides who is allowed; the door does that before it calls an operation.

**Do I need this?** Install it only to build a new door, such as a server or an MCP server. To use Superbee itself, install the CLI instead:
`npm install -g superbee`. Every Superbee package shares one version number.

## Operations

| Operation | Answers | Ports |
|---|---|---|
| `documents.read.v1` (`documentsRead`) | One whole document and its version | `store` |
| `documents.query.v1` (`documentsQuery`) | Document heads matching exact filters, title/id/Kind substrings (`match`) and Core's selection options (`fieldsAnyOf`, `open`), at most 100, or only their `count` | `store` (the edition is read from the bundle's root) |
| `bundles.model.v1` (`bundlesModel`) | The bundle's declared Kinds and relationships | `store` |
| `documents.search.v1` (`documentsSearch`) | Ranked hits with excerpts | `search` (Core's `SearchSource`), optional `searchScope` |
| `documents.edges.v1` (`documentsEdges`) | Link rows matching selectors, in written order, up to 1,000 a page; pass `next` as `after` for the next | `edges`, an edge source (`@superbee/core/edges`): Core's in-memory one, the local index, or a door's own link index behind the same interface |
| `documents.connected.v1` (`documentsConnected`) | A search's best matches, or one document, and the documents within 1 to 3 links of them, each with the path that reached it; at most 100 | `search` and `edges` (its `walk`) |
| `bundles.folder.v1` (`bundlesFolder`) | One page of a folder's children | `listFolder`, a folder listing |
| `documents.history.v1` (`documentsHistory`) | One page of a document's versions | `history`, a paged history |
| `bundles.graph.v1` (`bundlesGraph`) | Every document head, the declared model and every link, in one bounded read | `store`, and `listDocumentIds` or `readIndexedGraph`; optional `validateSnapshot`, `graphCache`, `bundleId` |
| `documents.relationships.v1` (`documentsRelationships`) | One page of a document's direct incoming and outgoing links | the graph's ports, or `readRelationshipPage` (a relationship index) with `bundleId` |
| `bundles.inspect.v1` (`bundlesInspect`) | The bundle's description, the tools the caller may use, its store's capabilities | `describeBundle`, `offeredTools`, `capabilities` |
| `bundles.list.v1` (`bundlesListContract`) | The bundles a connection can reach: contract only, for a door to parse and seal with | none |
| `documents.create.v1` (`documentsCreate`) | Creates one new document, never overwriting; a refusal says whether anything was saved | `store`, optional `actor`, `producer`, `kinds`, `clock`, `onSaved` and `rules` |
| `documents.update.v1` (`documentsUpdate`) | Changes fields, one passage or the body of a document at the version read, or applies one field action; drops a link only when the door says the person approved it; a whole body, or a fieldAction edit or replace-all, needs `expectedVersion` | `store`, optional `actor`, `producer`, `kinds`, `clock`, `onSaved`, `checkCandidate`, `links` and `rules` |
| `documents.replace.v1` (`documentsReplace`) | Replaces a document's whole authored frontmatter and body at the version read, keeping its stored managed frontmatter | as update |
| `documents.verify.v1` (`documentsVerify`) | Records that the door's `actor` verified a document (OKF 0.2, 0.3): appends `{ by, at }` to `verified` at the version read, and answers the trust tier | `store`, `actor` (the verifier), optional `producer`, `kinds`, `clock` (the instant recorded), `onSaved` and `checkCandidate` |
| `documents.delete.v1` (`documentsDelete`) | Removes a document at the version read, and names the removal | `store`, `deleteDocument`, the removal |
| `kinds.change-field.v1` (`kindsChangeField`) | Adds or removes one field on a Kind; a narrowing change is checked against the documents of that type before and after the save | `store`, optional `actor`, `producer`, `kinds`, `clock`, `onSaved` and `readLimitExceeded` |
| `kinds.preview-draft.v1` (`kindsPreviewDraft`) | A Kind drafted for a type from its documents (or a built-in recipe's definition), the findings the documents would have under it, and the plan's token | `store`, optional `readLimitExceeded` |
| `kinds.apply-draft.v1` (`kindsApplyDraft`) | Saves exactly a previewed draft, or refuses if the documents or definition changed; checks the documents again after the save | `store`, optional `actor`, `producer`, `clock`, `onSaved` and `readLimitExceeded` |
| `links.add.v1` (`linksAdd`) | Appends one link to a document's body; adding it again changes nothing | `store`, optional `actor`, `producer`, `kinds`, `clock`, `onSaved` and `checkCandidate` |
| `recipes.preview-evolution.v1` (`recipesPreviewEvolution`) | The plan to upgrade what a recipe installed, and its token | `store`, `recipeSources` |
| `recipes.apply-evolution.v1` (`recipesApplyEvolution`) | Applies exactly a previewed plan; a refusal says what was written | `store`, `recipeSources`, optional `actor` |
| `recipes.preview-install.v1` (`recipesPreviewInstall`) | The documents a recipe would create, what blocks them, and the plan's token | `store`, `recipeSources`, optional `connectors`, `views`, `setLimits`, `readTargets`, `checkDefinitions`, `commitSet` (its presence), `mayApply` and `onInstalled` (Core's result when nothing is to be created) |
| `recipes.apply-install.v1` (`recipesApplyInstall`) | Creates exactly a previewed plan's documents with Core's installer; a refusal says what was written | `store`, `recipeSources`, the preview's optional ports (`commitSet` among them; `onInstalled` gets Core's whole install result) and optional `actor` |

The optional write ports are the door's to set, never input keys:

- `onSaved(saved)` receives what the write saved in full (the document, the stored one it replaced,
  Core's warnings with their messages, a field action's whole scope, the edition). The answer never
  carries more for it.
- `links: "replace"` says the person approved dropping links (for example from a diff that shows
  the removal). Absent, an update or replace whose body drops a link is refused.

Every door gets the same behavior for the rest: `timestamp` and the other managed fields are the
write's (a caller sending one is refused, and on OKF 0.1 a change moves `timestamp` to the write's
instant); a replace keeps the stored managed fields as stored; a link's text may change; a body
that looks like a truncated preview is refused; and the type may change, checked strictly under the
new Kind, but is never removed.

- `rules` names Core's rules the write runs beyond the ones every write runs. Every write keeps
  `docs/bundle`'s declared `bundle_id` (update, replace) and refuses a `docs/dependencies` that
  gains a problem Core's parser drops (create, update, replace). The one rule a door names is
  `convention_schema` (create, update, replace): a Convention keeps its type, `governs` and
  `fields`, which change through `kinds.change-field.v1`, and a new Convention never governs a
  type a stored one governs (case, spacing, hyphens and underscores ignored); its title, body,
  links and other settings may change. The local ports run it; the hosted service proves a
  Convention change itself.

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

## Find tools and operation IDs

Omit `operations` from a `bundles.inspect.v1` request to see all **tool names** this connection
can use on the bundle. An empty array selects none. The optional filter accepts a fixed set of
**operation IDs** (`INSPECT_OPERATION_IDS`). A valid ID such as `documents.read.v1` returns no
tool if this connection cannot use it.

For example, the full result can include `search_documents` even though filtering on
`documents.search.v1` returns `invalid_input`. To find IDs you can run, use `superbee op list`
for the CLI's current bundle or `list_operations` for reads in the local MCP app's selected
workspace. Each client lists its own supported operations.

## More

The layers, boundary rules and run steps are described in
[docs/architecture/operations.md](https://github.com/Holaxis-ai/superbee/blob/main/docs/architecture/operations.md).
