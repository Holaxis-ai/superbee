# Operations

An operation is one thing a caller can ask of a bundle, such as reading a document. The
operations layer (`packages/operations`, `@superbee/operations`) holds each operation once, so
every door that offers it gives the same answer.

## Layers

| Layer | Where | Knows about |
|---|---|---|
| Engine | `@superbee/core` | Files, Kinds, links, validation |
| Operations | `@superbee/operations` | Each operation's id, input and answer schemas, refusal codes, bounds, and the code that runs it |
| Ports | Handed to operations by a door | What an operation may touch: `store` (Core's `StorageBackend`), and for some reads one narrow member more (see below) |
| Doors | The CLI, MCP servers, the View bridge, a hosted door | Transport, and who is calling |
| Admission | A door, never this package | People, workspaces, tenants, grants |

## Boundary rules

1. **Dependencies point one way.** Operations import Core's public entry points and zod. Core
   imports nothing from operations. Nothing in this repository imports a door or a hosted package.
   `packages/operations/test/import-direction.test.ts` checks this.
2. **Operations never decide who is allowed.** A door admits the caller, then hands in ports
   already scoped to what that caller may touch. The caller context carries only what any caller
   has: `requestId`, `now`, `deadline` and `signal`.
3. **The wire does not change.** An operation keeps its id, its envelope
   (`{ok, operationId, data}` or `{ok, operationId, error: {code, message, retryable}}`), its key
   order and its schemas. The JSON Schema a door advertises comes from `jsonSchema()`, and tests
   compare it with the shared sync fixtures in `packages/core/test/fixtures/hosted-sync-v1/`.
4. **Search is a port.** `documents.search.v1` runs Core's search engine over Core's
   `SearchSource`, which a door hands in like the store. No operation builds an index or owns a
   limit on the corpus; a source over its own bound throws Core's `SearchLimitError`.

## The operations

All are reads except the four document writes (`documents.create.v1`, `documents.update.v1`,
`documents.replace.v1`, `documents.delete.v1`), `documents.verify.v1`, `kinds.change-field.v1`, `kinds.apply-draft.v1`, `links.add.v1`, `recipes.apply-evolution.v1` and `recipes.apply-install.v1`. Each is a contract in `@superbee/operations/contracts` and an operation in
`@superbee/operations`, with the id and schemas a door already serves.

| Operation | What it answers | Ports |
|---|---|---|
| `documents.read.v1` | One whole document and its version | `store` |
| `documents.query.v1` | Heads matching exact filters and optional `match` (1–200 UTF-16 code units, every whitespace-separated word a case-insensitive substring of the title, id or Kind, blank input refused), id order or newest first, at most 100, keyset paging in id order; unparsable documents named in `skipped`, and so is a head whose frontmatter is over 16 KiB or holds what canonical JSON cannot encode (`.inf`, `.nan`, nesting past 16 levels), with its reason (`QUERY_OVERSIZED_HEAD_REASON`, `QUERY_UNENCODABLE_HEAD_REASON`), left out before the limit; a page over 512 KiB is `result_too_large` | `store`; the edition is read from the bundle's root |
| `bundles.model.v1` | The declared Kinds and relationships as Core projects them (with each Kind's field types, horizon, reading order, undeclared-field policy and deprecation policy where it declares them), the versions they came from, and a version over the model. A root that names no edition is OKF 0.1, and so is a bundle with no root `index.md` (its `rootVersion` is null) | `store` |
| `documents.search.v1` | Core's ranked hits with excerpts, facets and a cursor; search names unreadable documents in `skipped` (the first 20 in id order, reasons cut to 300 characters; `corpus.skipped` counts them all) | `search` (Core's `SearchSource`); optional `searchScope`, what a cursor binds to besides the corpus |
| `documents.edges.v1` | Link rows matching `from`, `to` and `text` selectors, in written order (by linking document in code points, then as written), at most 1000 a page and fewer when their text would pass 1 MiB; `next`, when more match, is passed back as `after`. A write between pages that adds or removes links before the cursor in its document repeats or skips that many unchanged links | `edges`: an `EdgeSource` (`@superbee/core/edges`), Core's in-memory one, the local index, or a door's link index |
| `documents.connected.v1` | A search's 10 best matches (or one document by id), then every document within 1 to 3 links of them, both directions, each once with the shortest path of links that reached it (ties broken by the edge source's walk order); heads only, at most 100 documents in all, `more` when the walk was cut. Links to missing documents or other bundles are not followed; an edge source not ready refuses as `documents.edges.v1` does | `search` (as `documents.search.v1`) and `edges`, whose `walk` follows the links (Core's in-memory one, the local index, or a door's link index) |
| `bundles.folder.v1` | One page of a folder's direct children | `listFolder` (`FolderLister`): a folder listing |
| `documents.history.v1` | One page of a document's versions, newest first | `history` (`HistoryReader`): a paged history |
| `bundles.graph.v1` | Every document head, the declared model (as `bundles.model.v1`) and every link, in one read: at most 1000 documents, 10000 links, 8 MiB of documents and 2 MiB of answer, else `result_too_large`; `readIdentity` is a version over the answer | `store`, and `listDocumentIds` (every id) or `readIndexedGraph` (a door's index); optional `validateSnapshot` (run last), `graphCache` (released answers) and `bundleId` (in the identity) |
| `documents.relationships.v1` | One page of 30 of a document's direct links, each neighbor, direction and label once, with the neighbor's title | the graph's ports, projected from the graph with a cursor bound to its `readIdentity`; or `readRelationshipPage` (Core's `RelationshipPageReader`) and `bundleId`, which its cursor names |
| `bundles.inspect.v1` | The bundle's description, the tool names the caller may use on it (optionally narrowed to a fixed list of operation ids) and its store's capabilities | `describeBundle`, `offeredTools` (admission: the door's), `capabilities` |
| `bundles.list.v1` | The bundles a connection can reach, at most 100. Contract only: the listing is the door's directory and admission, and a single folder has none | none |
| `documents.create.v1` | Creates one new document with Core's create-only mutation, never overwriting; refuses an id that is not canonical or would share a file or folder with a stored one under the export's fold; a refusal says `not_applied` or `unknown` | `store`; optional `actor`, `producer` and `rules` |
| `documents.update.v1` | Changes part of a stored document with Core's patch mutation at the version read: fields to set or remove, one passage (`bodyEdit`) or the whole body, or one field action alone (tags, sources, or `replace-all` on a Kind field of type `string-list` or `https-url-list`); never managed frontmatter, and on OKF 0.1 a change moves `timestamp` to the write's instant. The type may change, checked against the new Kind, and is never removed. A link's text may change; a body that drops a link is refused unless the door says the person approved it, and a truncated preview is always refused. An update sending a whole body, or a fieldAction edit or replace-all, needs `expectedVersion` | `store`; optional `actor`, `producer`, `links: "replace"`, `rules` and `checkCandidate` |
| `documents.replace.v1` | Replaces a stored document's whole authored frontmatter and body with Core's replace-document mutation at the version read, keeping its stored managed frontmatter as stored; never creates; the type may change and links follow the update's rules | `store`; optional `actor`, `producer`, `links: "replace"`, `rules` and `checkCandidate` |
| `documents.delete.v1` | Removes a stored document at the version read; links to it are neither checked nor changed; the receipt's `version` names the removal | `store`; `deleteDocument` (`DocumentDeleter`): the removal, with its own compare-and-swap |
| `documents.verify.v1` | Appends one OKF verification event `{ by, at }` with Core's verify mutation at the version read, checked strictly against the Kind; `by` is the door's `actor` and `at` its clock, never input; refuses OKF 0.1 (`verification_unsupported`), a door with no actor the edition can record, and a door whose `producer` is not its actor (`verifier_refused`) | `store`; `actor`; optional `producer`, `clock` and `checkCandidate` |
| `kinds.change-field.v1` | Adds or removes one field on a Kind, as a patch of its definition; a narrowing change is checked against the documents of that type first (`definition_incompatible` names those it would make invalid, nothing saved) and again after the save, best effort (`data.warnings`) | `store`; optional `actor`, `producer`, `kinds`, `clock`, `onSaved` and `readLimitExceeded` (the store's own read bound, answered as `instance_bound`) |
| `kinds.preview-draft.v1` | Core's draft of a Kind for a type no Kind declares anything for: inferred from the documents of that type (at most 5,000), or a built-in recipe's definition of it; the findings the documents would have under it, the declarations it leaves out with their cost, and the token an apply sends back | `store`; optional `readLimitExceeded` |
| `kinds.apply-draft.v1` | Makes the draft again and saves it only if the token matches (else `version_conflict`): creates the definition, or rewrites a declined one in place at the version read; checks the documents again after the save, best effort, warning on any that fail beyond what the preview measured | `store`; optional `actor`, `producer`, `clock`, `onSaved` and `readLimitExceeded` |
| `links.add.v1` | Appends one link to a stored document's body; the same target and text again changes nothing; Core's link findings come back as warnings and never block it | `store`; optional `actor`, `producer`, `kinds`, `clock`, `onSaved` and `checkCandidate` |
| `recipes.preview-evolution.v1` | Core's plan to upgrade what a recipe installed, with the token an apply sends back; at most 100 blockers, all counted | `store`; `recipeSources` (Core's `RecipeSource` list) |
| `recipes.apply-evolution.v1` | Applies exactly the previewed plan, or refuses saying what was written | `store`; `recipeSources`; optional `actor` |
| `recipes.preview-install.v1` | The documents a recipe would create at a retained time (`preparedAt`), each target's action, what blocks the plan, and the token an apply sends back | `store`; `recipeSources`; a door's limits, each optional: `connectors`, `setLimits`, `readTargets`, `checkDefinitions`, `mayApply`; and `onInstalled` (Core's result). Every door installs into every edition Core writes, keeps a document that matches the recipe's or that this recipe wrote at an older version, blocks any other different target (`target_conflict`), and installs Kinds that link to a Kind the bundle lacks (listed as `missingKinds`) |
| `recipes.apply-install.v1` | Creates exactly the previewed documents with Core's installer, all at once through `commitSet` where the door gives one, or refuses saying what was written. A View's HTML file travels in the same set as its registry (`files`), so both are saved or neither; without a set, the file is written through `store` before its registry. Every door installs Views | `store`; `recipeSources`; the preview's limits; optional `actor`, `commitSet` (`InstallSetCommit`: Core's `DocumentSetCommit` plus the View files the set creates) and `onInstalled` (Core's whole install result) |
| `views.list.v1` | One page of the bundle's registered Views in id order, at most 100, keyset paging by `after`: each document Core's registration rule accepts (`parseRegistration`: typed `View`, its id under `views-registry/` or `pages-registry/`, its entry under `views/` or `pages/`, a valid `entry_version` when given), with its version, declared `access` and, where the document has them within their bounds, `title`, `description`, `presentation`, `actor` and `timestamp`. The entry is not read: whether a View's HTML runs is checked when it opens | `store` |

Core's `StorageBackend` has no link index, folder listing or paged history with a sequence
number, so those three reads take a port of their own. Its `delete` names no removal, so
`documents.delete.v1` takes the removal as a port too: a store that keeps what it removed names the
removal itself, and may answer a repeat at the same version as unchanged. A door with a database index provides
them; a door over plain files can build them from Core (`queryEdges`, `list`, `versions`) when it
offers the operation.

`@superbee/operations/local` builds those ports, and a search source, from Core over any store:
`localPorts(store)` hands in every port and `localOperations` lists what they answer. A local
bundle keeps no record of a removal, so its `deleteDocument` names one by its content (the id and
the version that left), and a document already gone is `document_not_found`. Its writes refuse a
body that drops a link, as every door does until the person approves the removal, and run
`convention_schema`, since nothing else checks a folder's Conventions. It is for a
door over a local bundle (the CLI's `op run`, a local MCP server); it reads the documents it needs
on each call, so it is no index, and one set of ports may serve a long-lived caller and overlapping runs. Search builds
Core's in-memory source on each search, with Core's corpus bound, unless the door hands in its own
source builder (`searchSource`).

The CLI runs its local reads through these: `doc read` (`documents.read.v1`), `list`/`query`
(`documents.query.v1`, every page in id order; the comma sets, logical `progress_status`, `--open`,
newest-first order and the total count are the command's own, over those pages, with the folder
listed once per command; a head the operation cannot answer is skipped and named), `search` (`documents.search.v1` over the local search index), `doc
history` (`documents.history.v1`, paged) and `view list` (`views.list.v1`, every page; the web
launcher lists the same rows), and `link connected` runs `documents.connected.v1`. Its `kind field` runs `kinds.change-field.v1`, and `kind draft` runs `kinds.preview-draft.v1` (without `--apply`) and `kinds.apply-draft.v1` (with it); `kind dismiss` creates the decline record with `documents.create.v1`. The local MCP app reaches every local operation through
the CLI's `view-workspace/v1`: a workspace's `runOperation` runs it on the folder (a hosted
checkout's folder too, with its writes held to what sync can send), and the catalog runs a local
or Git workspace's operations by id.

A door chooses the recipe sources it offers: built-ins anywhere, a folder or a plugin only where the
caller is on the same machine. The plan token binds the recipe's content digest, not where it was
found, so a token previewed through one door applies through another that offers the same recipe.

Not here yet: `documents.relationships.v1` (its cursor names its bundle, and changing that changes
its schema), `bundles.graph.v1` (its read identity covers a door's bundle key, and it reads a
door's graph index and cache), `bundles.inspect.v1` and `bundles.list.v1`.

## Local relationship pages

With a `relationshipScope`, new `documents.relationships.v1` reads use Core's edge source at every
bundle size. As in indexed Views, these pages include graph nodes only (typed concepts in OKF 0.3).
They sort by direction, neighbor ID in Unicode code point order and full label key. Cursors seek
after that position in the current folder, so edits can change later pages. A missing node returns
`document_not_found`. A malformed root, unknown edition or malformed document refuses the page
even on a large bundle. Use `documents.edges.v1` for diagnostic reads that can skip broken documents.

Pass cursors back unchanged. An existing graph offset still uses its original graph order and
requires its original read identity. Graph-only callers keep that behavior. A dedicated
`readRelationshipPage` provider continues to own all its pages and cursors.

## Local document heads

A document head contains its ID, version and full frontmatter. Operations owns matching,
ordering and page refill. Core's `headQueryStore` keeps one bundle edition for the query.
The CLI and local UI use `localCatalogReader` with the same private index. Listings can
read heads without building a full-text or link index.

When opening that private index, the CLI enables `cacheDocumentHeads`. Graph and search
refreshes can then supply heads from documents they already parsed. Standalone Core callers
must opt in because frontmatter can include arbitrary fields. The reader still checks the
root version, file access and current stamp before reusing a row. Uncertain or lossy rows
require a file read. A failed metadata write only costs a future read. The graph and search
generation protects their own answers and does not certify a listing.

## The pieces

- `OperationContract`: `id`; `input` and `data` (strict zod objects); `refusals` (every code it
  can give, the runner's included, in its own wire order); optional `messages` and `retryable`
  (the operation's own wording and retry table); optional `error` (keys a refusal carries after
  `code`, `message` and `retryable`, such as a write's state); `maximumInputBytes` and
  `maximumOutputBytes`; `writes: true` on an operation that changes the bundle (absent: it only
  reads; a write's `writeStates`, see "Writes" below). `defineContract()` checks one when its module loads.
- `Operation`: a contract plus `run(ports, input, context)`. `Ports` is a type parameter
  (`StorePorts`, `{store}`, by default), so an operation that needs a search port asks for it and
  no other operation does. `defineOperation(contract, run)`.
- `OperationRefusal(code, message?, details?)`: what `run`, or a port it calls, throws to refuse.
- Entry points: `@superbee/operations/contracts` carries contracts, schemas, envelopes and the two
  generators with no Core at all: its modules import only zod and each other, so a browser client
  that may not load Core can validate and advertise every contract. The few rules and constants of
  Core's the contracts need (the concept-id rule, the bundle sections, search's limits) are copied
  in `contract-rules.ts`, and `test/contract-rules.test.ts` fails when a copy differs from Core's;
  `test/contracts-without-core.test.ts` loads the entry with Core unresolvable. (Its type
  declarations still name Core's `StorageBackend` in `StorePorts`, a type only.) `@superbee/operations` adds the operations and the run steps. `@superbee/operations/local`
  adds the ports for a local bundle (Node only). `@superbee/operations/tools` is contracts only
  too: one row per operation with its agent tool name, title, description and MCP annotations, so a
  local MCP server and a hosted one offer the same words. Each door chooses which rows it offers.
- The run steps, which every door uses:
  - `parseInput(op, input, context, {schema?})`: bound and parse.
  - `runParsed(op, ports, input, context)`: run on the bare input.
  - `seal(op, data, {schema?, maximumOutputBytes?, saved?})`: check the whole answer against its
    schema, bound its canonical JSON, and build the envelope. After a write has saved, `saved`
    makes a failing check answer an unknown outcome, not a refusal that says nothing was saved.
  - `refusalFor(op, error, context, {refuse?, saved?})`: map a failure. The request's own state
    first, then `OperationRefusal`, then Core's errors, then the door's own mapping for its
    admission, ports and stores, then `internal_error`.
  - `runOperation(op, input, ports, context)` is the four with nothing in between. It never throws.
- `answerSchema(operation, door?)`: the envelope schema, bare or with a door's `data`, `refusals`
  and `error` additions.
- `refusal(operation, code, {message?, details?})`: a refusal for one of the operation's own codes.
  It throws for a code the operation does not list.
- `jsonSchema(schema)`: the one JSON Schema generator. Its output is wire.

## Adding an operation

1. Write the tests first: the exact answer bytes over `MemoryBackend`, each refusal, the bound,
   and, for an operation that already has a door, its JSON Schema against what that door
   advertises today.
2. Add `src/<area>-<verb>-contract.ts` with `defineContract({...})`, and `src/<area>-<verb>.ts`
   with `defineOperation(contract, run)`. `run` calls Core; refuse by throwing `OperationRefusal`
   or Core's errors, and call `checkActive(context)` between long steps.
3. Rules across input fields (for example, "`after` only in id order") go in `run`, which throws
   `OperationRefusal("invalid_input")`. Never put them in a refinement on `input`: a door spreads
   `input.shape`, which would drop the rule, so `defineContract` refuses an `input` with one.
4. If it needs to touch something besides the store, give it its own ports type with one narrowly
   typed member more, and say which doors can provide it. Do not widen `StorageBackend` for it.
5. A refusal the package has no message for gets one in the contract's `messages`; a retryable one
   goes in `retryable`.
6. Export the contract from `src/contracts.ts` and the operation from `src/index.ts`.

There is no registry here. A door lists the operations it offers.

## Writes

`recipes.apply-evolution.v1` is the first operation that writes; later writes follow it.

1. **A contract that writes says so, in one place: `writes: true`.** Absent, the operation only
   reads, and a door may list it as read-only. A write lists
   `WRITE_REFUSALS` (the runner's refusals and `write_outcome_unknown`), and may narrow
   `WRITE_STATES` with `writeStates`.
2. **Every refusal of a write says what was written, as `writeState`, first after `retryable`.**
   `not_applied`: nothing. `partial`: some of its writes were made and the rest were not.
   `applied`: every write was made, but the operation could not finish. `unknown`: a write may or
   may not have saved. The runner owns the key: the answer schema adds it, and a contract may not
   declare it.
3. **Unknown unless known.** A refusal of a write's input says `not_applied`. Otherwise the
   operation says what it knows by throwing its own refusal with a `writeState`; anything it does
   not classify (`internal_error`, the request stopping, a door's own code for a failure) says
   `unknown`. A write's own refusal comes before a stopped request; the runner does not check the
   request again after `run`; and `seal` treats a write's data as saved, so an answer that fails
   its check reads `write_outcome_unknown`.
4. **A write retries nothing by default.** A refusal carrying `writeState` says `retryable: false`
   unless the contract names the code in `retryable`.
5. **A preview and an apply, two ids.** The preview's token binds what it read; the apply recomputes
   and refuses `version_conflict` (with `not_applied`) when the preview no longer matches, the same
   code a lost compare-and-swap during the writes gives (with what was written). There is no
   request-id lookup; a re-preview shows the bundle as it is.
6. **A refusal keeps its cause.** `OperationRefusal`'s `cause` is the failure behind it, for a door
   in the same process that presents failures its own way (the CLI keeps its error codes this
   way). It never reaches the answer. A create's refusal of a reserved, non-canonical or colliding
   id carries Core's own error for that id, which names the spelling to use.
7. **Who writes comes from the door.** An actor is a port the door fills from the caller it
   admitted, never an input field. So is the content producer (`producer`, stored as
   `generated.by` on OKF 0.2 and later, the actor when absent): an agent writing for a person
   passes the person as `actor` and itself as `producer`. A producer never names a person
   (`human:`), and a verify refuses one that is not the actor (`verifier_refused`): a verification
   is the person's own act. `localPorts`, the CLI's `localBundlePorts` and `runLocalOperation`, and
   the View workspace (`openViewWorkspace`, `createViewWorkspaceCatalog`; its operation writes and
   View saves) take both.

### Document writes

Create, update, replace and delete share their answer and refusal shapes, in
`document-write-schemas.ts`: the receipt (`documentId`, `version`, `changed`, then what the write
passes on: `scope`, `warnings`, `guidance`, `links`; a delete's receipt is its own), the refusal
details (`currentVersion`, `diagnostics`, `inputIssues`; an update adds `fieldActionDetails`) and
the message of each refusal code, the same for every write but `invalid_input`.

- **Two write states.** A document write saves one document, so `writeStates` is `not_applied` and
  `unknown`. `retryable` is the literal `false` in the contract's `error`, so the schema says what
  the runner does.
- **The store's first write is the line.** The shared runtime (`document-writes.ts`) wraps the
  store; the first `write*` or `delete*` call starts the save. Every refusal before it says
  `not_applied`, the request stopping included. After it, the store's own refusals before it writes
  a byte (the compare-and-swap's, a non-canonical id, an id the filesystem holds under another
  spelling) still say `not_applied`, and anything else says `unknown`. Each write reuses this
  runtime with its own contract rather than copying it. A delete's save is its `deleteDocument`
  call; an absent document there says `not_applied` too.
- **Bundle rules are the door's to ask for.** Create, update and replace run Core's rules for the
  bundle's own documents only when the door names them (`rules`): a Convention keeps its type,
  `governs` and `fields` (`convention_schema`; or, for `doc write`, is not replaced whole at all),
  `docs/bundle` keeps its declared id, `docs/dependencies` gains no problem the parser drops; and,
  for a door whose empty body means none was given, a replace does not blank a stored body. The
  hosted service has its own checks that answer first and decide differently (its definition
  writers' proof, sync pushing `docs/bundle` and `docs/dependencies` as they are), so none is on
  by default; the local ports turn on the three bundle rules. Each refusal is `invalid_input` with
  its own fixed message and input issue, saying what to do instead.
- **Every write lists the id refusals.** `document_id_not_canonical` and `document_id_collision`
  are on every write's list: without them, an id a filesystem holds under another spelling would
  answer `write_outcome_unknown` when nothing was written.
- **Schema refusals name what to fix.** A contract whose refusals carry `inputIssues` gets them from
  `parseInput` for a schema failure: the input path and a fixed message per issue code, never
  Zod's text, which can quote a value.
- **Nothing quotes a value.** A Kind finding carries a fixed message per code (or Core's words where
  they name only the Kind's declarations), the field or section, the Kind id, the allowed values and
  the declared type. An input issue carries a path of keys and positions and a fixed message.
- **Rules across fields run in `run`.** `frontmatter` and `body` are optional in the create's
  schema, so a door with another way to supply the document (a create recovered from its own store)
  can spread the shape; `run` refuses an input without them. An update's rules (one kind of change,
  `removeFields` beside `setFields`) run there too, and name every rule that fails.
- **What a version means.** Update, replace and delete take `expectedVersion`, the version from the
  caller's read, and refuse `version_conflict` with the current one when the document has moved.
  An update may omit it: each attempt then saves with a compare-and-swap at the version it read,
  up to Core's attempt bound, then `version_conflict`; a field action `edit` or `replace-all`
  still needs it. A delete of a document that is already gone answers ok with `changed: false`
  and no versions (`deleted` is the end state; `changed` says whether this call removed anything).
- **What a door may hand in.** Create, update and replace take `DocumentWritePorts`: the `store`,
  and optionally `actor`, `producer`, `kinds` (the Kind registry, when the door already loaded it
  from this store for this write; otherwise the write loads it) and `clock` (the instant the write
  stamps, such as one instant for every document a recipe installs; otherwise the request's `now`).
  A delete reads no Kinds and stamps no time. Update and replace also take an optional
  `checkCandidate(stored, candidate)` (`CandidateCheck`): the door's own check of the change, given
  copies of the stored document and the candidate (the stored document with the change applied,
  before the managed frontmatter is stamped). It runs on the candidate the write would save (with
  `expectedVersion` there is one attempt, and a concurrent write answers `version_conflict`
  rather than building another; without it, it runs again on each attempt's candidate), after Core's body guard and before the write's own checks and
  the Kind check, so a door that refuses a caller for what it may write answers before any Kind
  finding. It refuses by throwing an `OperationRefusal`, answered with `writeState:
  "not_applied"`; for a code outside the contract, `refusalFor` keeps that state when the door's
  `refuse` names none. Anything else it throws is read like one of Core's own errors. Create has
  no such port: its candidate is its input, which a door checks before it runs the create. Delete
  builds no candidate.
- **The edition gate.** A bundle whose edition Core cannot author is not changed: update, replace
  and create get Core's gate inside the mutation, and delete runs the same gate (`deleteDoc`'s)
  before it reads, each answering `validation_failed`.
- **The receipt fits.** An answer over `maximumOutputBytes` (16 KiB) drops `warnings`, `guidance`
  and `links` before the receipt itself.
- **What a door adds stays in the door.** A door that keys requests by bundle adds `bundleId`; one
  with more refusals (grants, its own stores) passes its whole refusal list and its error keys to
  `answerSchema`. A door's policy on what may be written where (reserved folders, definition
  documents) runs in the store it hands in, which may throw an `OperationRefusal` with
  `writeState: "not_applied"` before the save.
