# @superbee/cli

Reusable Superbee command implementation. The package bundles its dependencies into one
ESM library with a closed declaration surface. It does not install a binary or execute arguments
when imported. The `superbee` distribution owns the executable, installed skill resources, private
worker routing, and release identity.

**Do I need this?** Install it only to embed Superbee's commands in your own tool. To use Superbee itself, install the CLI instead:
`npm install -g superbee`. Every Superbee package shares one version number.

```js
import { configureSourceIdentity, registerExecutableEntry, main } from '@superbee/cli';
import { fileURLToPath } from 'node:url';

configureSourceIdentity({ name: 'superbee', version: '1.2.3' });
registerExecutableEntry(fileURLToPath(import.meta.url));
await main(process.argv.slice(2));
```

Configure identity before reading version/identity or dispatching commands. Configuration is
immutable: identical registration is idempotent; conflicting or late source identity fails.
Baked executable identity always takes precedence. Without configuration, source version is
`unknown`; without an explicit entry, helpers cannot select an executable for workers.

The API uses the process's cwd, environment, stdout/stderr, and exitCode. It supports one executable
identity per process, not multiple isolated command runtimes. Superbee command naming and legacy
recognition remain Superbee policy. Commands that install skills expect `SKILL.md` and `references/`
at the supplied executable's package root (the parent of its `dist/` directory).

Build from the repository root. The root build schedules prerequisites, this package, and the
executable before source and distribution tests run. This package releases with every other
public package from one `v<version>` tag through `release.yml`; direct workspace `npm publish` is
refused. See [the maintainers' guide](../../docs/maintainers.md#releases).

## Supported surface

The first-party executable supplies its Windows host policies. Its restricted runtime enables
project setup, create-only initialization and document creation, and structured local reads.
Standalone Git boards keep their separate sync and guarded update operations.
[Native Windows instructions](../superbee/README.md#native-windows-local-projects)

The supported API is what the package exports:

- `configureSourceIdentity`, `registerExecutableEntry` and `main`;
- the identity readers `cliVersion`, `isBareVersionFlag`, `buildIdentityEnvelope`,
  `staticBuildIdentity` and `currentExecutableRealPath`;
- `createCliRuntime`, `createPosixCliRuntime` and `HostCommandError`;
- the adapter contract types exported beside them (`CliRuntimeOptions`, `CliDistribution`,
  `HostCommands`, `PrivateStateHost`, `FilesystemHostPolicy`, `BoardHostPolicy` and the types
  they reference);
- the `@superbee/cli/workspace-reader/v1`, `@superbee/cli/view-actions/v1`, `@superbee/cli/temporary-view-reader/v1`, `@superbee/cli/view-workspace/v1` and `@superbee/cli/resources` subpaths;
- the Node entry `@superbee/cli/hosted-client`;
- the `@superbee/cli/embedded-engine.json` data file.

`runManagedUiWorker` and `runUpdateRefreshWorker` are exported for first-party distributions
only. They implement private worker protocols whose arguments and behavior may change in any
release; other hosts must not call them.

Everything that is not exported is unsupported, including files under `dist/` reached by path.
Before 1.0 any release may change the supported surface. Pin an exact version and read the
release notes before moving it.

The command and View entries bundle their runtime dependencies and install without Core.
The optional Hosted client entry shares the consuming process's matching Core installation.
When an application installs Core alongside this package, pin both to the same version.

## Read a workspace from a plugin

On macOS or Linux, an exporter can open a catalog label or ID and read the selected working copy.

```js
import { openWorkspaceReader } from '@superbee/cli/workspace-reader/v1';

const reader = await openWorkspaceReader('catalog', 'planning');
for (const head of await reader.queryHeads()) {
  const document = await reader.read(head.id);
  console.log(document.id, document.version, document.body);
}
```

Use `openWorkspaceReader('directory', directory)` to open an explicit bundle directory.
The session exposes its display name, document heads in ID order, and
document reads with parsed frontmatter, Markdown body and an opaque version. Calls observe
the working copy independently. A document can change or disappear between calls. Hosted
checkouts use the CLI's existing freshness policy and include pending local edits.
Importing the versioned subpath loads only the reader's dependencies. The package still
ships its CLI runtime as a separate entry point.

## Confirm a registered View edit

Trusted local hosts on macOS and Linux can import `openRegisteredViewActions` from
`@superbee/cli/view-actions/v1`. Open a catalog workspace or directory with a registered
View ID and an explicit actor. The View must declare `bundle-propose` and already have
local approval for its current content. The session returns the admitted HTML, title
and content version so the host can present the same View that proposes the edit.

```js
import { openRegisteredViewActions } from '@superbee/cli/view-actions/v1';

const session = await openRegisteredViewActions('catalog', 'planning', {
  viewId: 'views-registry/task-editor', actor: 'human:editor',
});
try {
  const result = await session.prepare({
    kind: 'document.set-field', docId, field: 'status', value: 'done', expectedVersion,
  });
  if (result.status === 'prepared') {
    // The host displays the source, target, actor and exact before/after values.
    const confirmed = await askUserToConfirm(result.confirmation);
    const receipt = await session.finish(result.approvalToken, confirmed === true ? 'commit' : 'cancel');
    displayResult(receipt);
  } else {
    displayResult(result);
  }
} finally {
  session.close();
}
```

Keep the session and its one-use approval tokens in the trusted host. The embedded View
can propose a change. The host collects the person's decision. A conflicting document
version requires a new proposal and confirmation. Changed View content requires a new
launch with approval for those bytes.

## Render a document from a temporary View

A trusted local host can open an in-memory View with read access to a selected workspace.
Keep the session in the host. Present its workspace name, title, exact HTML and requested
access to the user before running the View in its sandbox. Only the trusted host collects
the decision. A newly opened session needs its own decision, including for identical HTML.

```js
import { openTemporaryViewReader } from '@superbee/cli/temporary-view-reader/v1';

const view = await openTemporaryViewReader('catalog', 'planning', {
  title: 'Ticket reader', html, access: 'bundle-read',
});
try {
  const approved = await askUserToTrust(view.workspaceName, view.title, view.html, view.access);
  await view.decide(approved === true ? 'approve' : 'deny');
  if (approved === true) {
    const { id, version, html, bounded } = await view.renderDocument('tickets/one');
    displayRenderedDocument({ id, version, html, bounded });
  }
} finally {
  view.close();
}
```

Each render checks the launch, applies the View bridge’s read limits and returns the
document version with inert rendered HTML. A bounded result means the renderer limited its
output. A refused read rejects with the bridge error code. Denying or closing the session ends its grant.

## Host interactive Views in a selected workspace

The experimental `@superbee/cli/view-workspace/v1` entry supports a trusted local host that
presents documents and runs registered or temporary Views. Call
`openViewWorkspace("directory", path, { actor })` or select a catalog ID or label with
`"catalog"`. Each workspace pins its working copy for the host's lifetime. An agent host
that writes for a person passes the person as `actor` and the connected agent as `producer`
(for example `{ actor: "human:pat", producer: "acme/agent-1" }`): the document is attributed to
the person and records the agent as its content producer (`generated.by`), for operation writes
and View saves alike. A producer that names a person (`human:`) or that the bundle's edition
cannot record is refused when the workspace opens. A verification is the person's own act, so a
workspace with a producer cannot verify.

The host can search, request inert document HTML, list registered Views and open a launch.
Present the exact source and requested access in trusted UI to collect approval. Send
frame reads through `request(launchId, message)`. Show the confirmation returned by
`prepare` and pass the human decision to `finish`. Keep the workspace, approval method
and tokens inside the trusted host. Close each retired frame's launch. When a suspended
registered View changes, `resume` mints a replacement with its own approval state.

For a host that lets people choose a workspace, call `createViewWorkspaceCatalog({ actor, producer })`.
Use `registrations()` for a picker. It reads only registered IDs and labels, so even a folder
on an offline drive cannot hold up discovery. A registration can be stale. Opening one always
checks the selected folder again. Use `list()` for advisory availability checks across the catalog.
It also attempts to resolve names and homes on the first page. These probes can block on local
filesystem calls. `reachable()` includes checkout
commands for workspaces without a folder here. `open(idOrLabel)` returns the same pinned
View workspace. `listOperations(idOrLabel)` and `runOperation(idOrLabel, operationId, input)`
run a local or Git workspace's operations on its files, and a hosted checkout's on its host with
the CLI's checkout binding and session. Handle the resolver's `folder_answers` and
`sign_in_required` stops alongside the success or refusal.

`localOperationTools()` lists the operations every workspace runs on its own folder, each with its
tool name, title, description and annotations from `@superbee/operations/tools` and the JSON
Schemas of its input and answer. `workspace.runOperation(operationId, input)` runs one and answers
its envelope, `{ ok, operationId, data }` or the refusal. A hosted checkout is its folder there:
reads see unsent edits, and a write is held to what sync can send.

Use `createBundlelessViewHost()` to present temporary HTML before choosing a workspace.
Open it with `{ title, html, access: "none" }`. Each host owns its launches and supports
inspection, bridge requests, polling, resume and close. Opening a registered View, saving
a View or granting data access requires a selected workspace.

## Embedded engine record

The bundle embeds the workspace source of Superbee's engine packages rather than their published
npm packages. `@superbee/cli/embedded-engine.json` records what one artifact embeds and can be
read without importing the library:

```js
import { createRequire } from 'node:module';
const engine = createRequire(import.meta.url)('@superbee/cli/embedded-engine.json');
```

- `schema` is `superbee.cli-embedded-engine.v3`.
- `packages` has one row per embedded `@superbee/*` workspace, derived from the bundler's inputs
  and from the files the asset generation stages embed (the compiled `@superbee/ui` application
  and the MCP resources): `name` and the workspace manifest `version`.
- `source` is the built `commit` and whether the working tree was `dirty`; either is `null`
  when unknown.

The record states what is embedded and from which commit. It does not claim, and cannot
establish, that the embedded Core or Server equals a published release: a version number alone
does not say so, because workspace source can move ahead of a release without a version change,
and a working-tree measurement inside the tarball would only describe the machine that built it.
The release workflow requires a pristine checkout at the recorded commit, equal to current main
and the tagged GitHub SHA, with successful CI, and builds Core, Server and this package from that
one commit at one version. It builds and packs once, proves the retained tarball's consumer
behavior and embedded inventory, then binds its exact bytes to a GitHub build attestation. The
finalizer checks registry bytes against `release.yml` and `refs/tags/v<version>`. A record alone is
not that proof; treat a build without this verified attestation as unreleased.

## Explicit host runtimes

`createCliRuntime` captures a trusted full distribution descriptor plus structural host, private
state, filesystem and board policies. Policy public fields, nested records/arrays and methods are
copied and frozen internally; ordinary methods compose through the captured public receiver.
Getters are evaluated during capture. Caller objects remain mutable. Opaque class-private state,
internal slots (such as Map/Date state), and methods pre-bound to a mutable receiver are outside this
structural contract. Callback closures can observe external OS facts; they must not use mutable
external configuration to change a captured lock namespace or other selected policy.

A trusted host may pass the optional `boardStateDir` when constructing the runtime. Otherwise
both runtime factories read `SUPERBEE_BOARD_STATE_DIR` at construction. Supply an absolute
path to a private, persistent directory outside Git checkouts and account state. The same
runtime location serves Git sync, automatic pull, session start, home and conflict resolution.
If the launcher omits the setting, the host's usual private-state policy supplies the directory.

Contexts with the same distribution may select different policies. Deferred workspace and
approval callbacks retain their construction context. The process still has one immutable full
distribution and executable identity. Runtime construction requires a resolvable executable and
validates all captured configuration before committing it. A refused construction leaves the
previous identity intact. The standalone `registerExecutableEntry` API retains its no-op behavior
for unresolved paths and does not establish executable authority for them.

## Local snapshot observations

[Try the offline JSON example](https://github.com/Holaxis-ai/superbee/tree/main/examples/integrations/local-snapshot).
By default, unlinked records stay unlinked. On a fresh local binding add `--create-missing`
to both bind commands to create up to 100 documents per run. The Kind needs a directory path,
no required body sections, and a source-owned title. Allow `new` in `auto_apply` and keep it out
of `needs_review`. Do not use this mode to adopt existing documents.

`source snapshot bind <source-doc> --dir <bundle>` previews consent for an ordinary source document;
repeat with `--accept <digest>` to save it. `source snapshot run <source-doc> --snapshot <ordinary.json>
--dir <bundle>` then emits `input_preview`, `effects_planned:false`, `applied:false`. Repeat with that
preview's `--accept <digest>` to ingest the exact input under current policy and private state.
Run requires previously accepted binding; an absent binding refuses without creating private state.
The bundle needs the target Kind and the existing valid record-overlay Signal Kind (for example the
existing source-feeds recipe definition). No executable profile or credential is selected.
Signal links use the actual source/target Kinds. The existing Signal definition's `from feed` link
names Source Feed, so it is omitted for a Reference snapshot source; its provider URN is retained.
A bundle may declare Signal links to its actual source and target Kinds for typed links.
See [Core's snapshot contract](../core/SNAPSHOT-SOURCES.md) for declaration, data, generation,
complete-scope, stable identity, ownership, and caller-associated evidence rules.

Input acceptance binds the exact source document head, target Kind and edition policy, bounds,
snapshot bytes and private state version. Creation counts are estimates. Execution builds one fresh
identity index and uses the existing target CAS/ownership conflict rules. A second identity claimant
added during execution can be detected only on a later fresh index/run; there is no bundle membership
transaction. Changed binding after observation history requires a deliberately new source document
and state key. Existing observations and original run/Artifact evidence are retained.

If a run stops mid-creation, inspect the destination first. Use the same actor and unchanged
input. Preview the run again with `--resume`, then add `--accept <digest>` to that command.
This explicitly accepts matching files and creates any missing ones. Changed files or ambiguous
matches stop the run for review. Each document is written separately. Back up human edits before
resolving any discrepancy. Source state lives on the machine where consent was granted.

`source snapshot check <ordinary.json> --inputs-file <explicit-map.json> [--settings-file
<original-settings.json>]` needs no bundle. The map is closed JSON:
`{"inputs":{"original-model":"/explicit/model.blend"},"required_identities":{"tool":"/explicit/tool"}}`.
Each namespace permits at most 64 logical IDs; required identities are optional. Only explicit paths
are read; snapshot evidence selects no files. Snapshot files are at most 2 MiB; each selection map
and original settings file is at most 64 KiB. Original inputs and required identities share a 128 MiB
per-check byte ceiling, using the existing comparison operation bound. Missing, unreadable or
unchecked dimensions remain unknown. Inputs, maps and settings must be ordinary files outside
bundle stores and private state; symlink/hardlink file ingress is refused or uncheckable.

Settings comparison uses the original invocation JSON's existing canonical JSON digest. All hashes
are observed now and caller-associated; they do not prove historical tool consumption. `current`
means equal to every declared required dimension with a nonempty original input basis. A known
mismatch is `stale`; otherwise unavailable dimensions or absent/empty basis are `unverifiable`.
Informational tool labels outside `required_identities` are outside that applicability claim.

## Hosted client

Install `@superbee/cli` and `@superbee/core` at the same exact version to use this entry in Node.
When upgrading, change imports from `@superbee/core/hosted-client` and
`@superbee/core/hosted-client/node` to `@superbee/cli/hosted-client`. Browser and Worker
adapters can use Core's runtime-neutral `@superbee/core/hosted-transport`.

`@superbee/cli/hosted-client` is the Node client for Hosted's `/sync/v1` routes. It reads
identity (`whoami`), the bundle list (`bundles`, with `readBundleListing`), documents (`reader`), document history
(`history`) and operations run by id (`listOperations`, `runOperation`). `within(slug)` returns
the same client naming every bundle-scoped request's bundle as `<slug>/<bundle-id>`.
Document reads and history run `documents.read.v1` and `documents.history.v1` by id on `run`; a
host from before that is read on its own `read` and `history` routes instead, decided once per
operation for each client.

```ts
import { bearerCredentials, createHostedClient } from "@superbee/cli/hosted-client";

const client = createHostedClient({
  target: { origin: "https://mcp.getsuperbee.com", syncPrefix: "/sync/v1" },
  credentials: bearerCredentials(() => getToken()),
});
const identity = await client.whoami();
```

The target is the origin and the sync prefix, `/sync/v1`. `syncRoutePrefix({ origin, audience })` derives the prefix from a protected-resource
audience and returns null when the audience has none. `credentials` is the transport carrier's
own credential provider: an async function returning the headers for one request. It is called
before every request, so it may renew a short-lived token. `bearerCredentials` builds one from a
token getter. The client never logs credentials, and its errors carry the route and code, never a
token.

Failures are typed and carry no wording for any particular surface:

- `HostedCarrierError`: transport. `denied` means no credential (nothing was sent) or the request
  was refused before sending; `unavailable` means the answer is unknown. `isAnswerTooLarge`
  distinguishes an answer larger than its bound.
- `MalformedAnswer` (`code` `MALFORMED_ANSWER`, `route`): the host answered something the
  contract does not admit. Retrying gets the same answer.
- `RemoteError` (`code`, `status`): the host refused the request, with its own code.
- `HostedRouteNotServed` (`code` `ROUTE_NOT_SERVED`, status 404, `route`): a `RemoteError` for a
  host from before the route.

Operation and history refusals the host states in a `200` (and `bundle_not_found`,
`unknown_operation` and `invalid_input`) come back as `{ ok: false, refusal }`, not as errors.

### Writing a document

`write` sends one whole serialized document (frontmatter and body, as a file holds it) to a hosted
bundle: a create of an absent id, or a replace at exactly the version the caller read.

```ts
const created = await client.write("notes", { id: "notes/today", document: text, expectAbsent: true });
const replaced = await client.write("notes", { id: "notes/today", document: edited, expectedVersion: version });
```

It returns one of:

- `{ status: "committed", version }`: the host stored it; `version` is the new head.
- `{ status: "conflict", reason: "version_conflict", currentVersion }`: the document is not at the
  expected version (for a create: it exists). `currentVersion` is the version the host serves, or
  null when it serves none. Nothing was written.
- `{ status: "conflict", reason: "concurrent_change" }`: another write to the bundle overlapped
  this one past the host's own retries. Nothing was written.
- `{ status: "refused", code, message }`: the host refused this write (`validation_failed`,
  `invalid_input`, `AUTH_REQUIRED`, `PERMISSION_DENIED`, a sync quota's `REQUEST_CAPACITY_*`, or
  `read_only` when the bundle serves no writes). Nothing was written.
- `{ status: "unknown", requestId }`: the host may or may not hold the write.

Every result names its `requestId`. A conflict is final for that identity: the client never
resends it, under that identity or a new one. Read the document and decide; another attempt is a
new `write`.

A write needs the bundle's capabilities (whether it serves writes, its OKF edition, the write
bound and the retention window). The client reads them once per bundle and workspace and holds the
answer for `capabilitiesTtlMs` (default 60,000 ms), shared by the client and its `within` clients
and never by `reader()`. So a write costs one round trip while its bundle's capabilities are fresh,
and two when they are read first; concurrent writes to one bundle share one read. A write refused
`read_only`, `invalid_input`, `validation_failed` or `PERMISSION_DENIED` (which is how a
`bundle_not_found` write answer arrives), or whose result is `unknown`, drops the held answer, and
a capabilities read that fails is never held, so the next write reads them again. Set
`capabilitiesTtlMs: 0` to read them before every write. The retention window that decides a
resend after an `absent` lookup (below) is never taken from a held answer: it is read again then.

Each write has one request identity and carries the client's binding, a digest of a random id the
client mints once (its `within` clients share it). When an answer is lost (a transport failure or
a deadline after sending), the client looks the identity up on the host and reports what the host
recorded. The host's outcome route tells a request it never received ("absent") from one still in
progress ("pending"), and the shared transport keeps the two apart. On either answer `write`
sends the same identity once more, which the host applies at most once; after "pending", an
earlier delivery is known to be held. Absence counts as
evidence only within the retention window the host serves in its capabilities
(`operationsRetentionMs`, less an hour's margin); past it, the result stays `unknown` and nothing
is resent. The client measures an intent's age by its own clock against the host's window, so that
margin holds only while the client's clock is within an hour of the host's. A resend refused before
it reaches the host's execution (no credential, access withdrawn, a spent quota) leaves the result
`unknown` too, since the first delivery may still commit; after a "pending" lookup, so does any
refusal before execution, a gateway's `400` included. The result's `refusal` (`{ code, message }`)
names that refusal, so an app can say why the write is waiting (for example, access withdrawn)
while it stays held; only the call that met the refusal reports it. Absence alone never settles
such a write: a delayed first delivery is authorized when it arrives, so it can still commit once
access returns. When the lookups themselves fail, or the caller's `signal` aborts after sending, the
result is `unknown`.

An `unknown` write can be resolved later in two ways:

- `lookupWrite(requestId)` makes one outcome lookup and never sends the write. When the host holds
  no outcome yet (absent or pending), the answer stays `unknown`.
- `settleWrite(requestId)` looks the identity up and, when the host never recorded it within its
  retention window or holds it pending, sends the same identity once more, as `write` would have.

Both answer `{ status: "unrecorded", requestId }` when the intent store holds no write under that
identity: it was never recorded there, or it already settled and left the store. Both return
`unknown` when the bundle's capabilities cannot be read, because the write may already have left.
`settleWrite` only looks up, sending nothing, when the host serves the bundle no writes. A
`signal` already aborted when `write`, `lookupWrite` or `settleWrite` is called is thrown as its
reason before any request; an abort during delivery leaves the write `unknown` and held.
`write` instead throws that failure, because it has sent nothing yet.

Until it settles, a write is held in an intent store: its operation, bundle (and workspace),
document id, document and digest, expected version, request identity and binding, which is
everything needed to rebuild the lookup exactly. The default store is in memory and lives as long
as the client. Pass `intentStore` (`put`, `get`, `delete`, and optionally `list`) to keep intents
durable across restarts (`openHostedClientJournal`, below, is one for Node); lookups use the
binding recorded with each intent. A service that
restarts with a durable store calls `heldWrites()` to find the writes that never settled
(including any recorded but never sent), then settles each with `settleWrite`. `heldWrites()`
throws `HostedIntentsNotListable` when the store has no `list`. A settled write leaves the store.

`write(..., { requestId })` with the identity of a held write resumes that write and applies
nothing new. A different write under a held identity, including the same write named in another
workspace, is refused before sending. The host refuses an identity it recorded for another
document (`invalid_input`). Calls on one client that name the same identity run one after another.

`write` throws only before anything is sent: a malformed input (`TypeError`), the typed error of
its capabilities read, or a failure of the intent store to record the write. Document deletion is
not part of `write`.

### Writing a blob

`writeBlob` and `deleteBlob` write one ordinary file (a blob: an image, a diagram, any bytes) to a
hosted bundle. A create names an absent key; a replace and a delete name the head they expect,
its version **and** content type (a `BlobPin`), so a type-only change is a replace too.

```ts
const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
const created = await client.writeBlob("notes", { key: "diagrams/flow.svg", bytes: svg, contentType: "image/svg+xml", expectAbsent: true });
if (created.status !== "committed") throw new Error(created.status);
let pin = created.head!; // { key, version, contentType }

const replaced = await client.writeBlob("notes", { key: pin.key, bytes: edited, contentType: "image/svg+xml", expected: pin });
if (replaced.status === "committed") pin = replaced.head!;

const read = await client.readBlob("notes", pin.key, { pin }); // bytes verified, or null if no longer at the pin
const deleted = await client.deleteBlob("notes", { key: pin.key, expected: pin });
```

Each call returns one of:

- `{ status: "committed", head, changed? }`: applied. `head` is the new head (null after a
  delete); `changed` is false for a replace the head already matched.
- `{ status: "conflict", reason: "version_conflict", actual }`: the head is not at the expected pin
  (for a create: the key exists). `actual` is the head now, or null when there is none (a delete of
  an absent key). Final for that identity.
- `{ status: "conflict", reason: "concurrent_change", message }`: another write overlapped this one
  past the host's own retries. Nothing was applied.
- `{ status: "refused", code, message }`: the host's own refusal, or one the client names. The
  host's codes are those it records under the identity (`backend_unavailable`, ...) and those it
  answers without writing and never records (`insufficient_scope` for a grant without blob writes,
  `bundle_not_found`, `request_capacity` in a `200` or a `429`, and `path_collision` for a create
  whose key, or one of its folders, differs from an existing document or blob path only by letter
  case or Unicode form under `foldPath`, the per-folder rule portable export applies; a create
  only, and it never resends: rename the key). A refusal of the second kind
  proves only that this attempt did not run, so it is final only when every earlier attempt of the
  write is proven not applied, which is always so for a write the client sends; a write whose
  earlier attempt was unclear is never sent again, only looked up, and stays `unknown`.
  `insufficient_scope`, `bundle_not_found` and `invalid_input` also drop the held capabilities
  answer, so the next write reads them again. The client's own codes are `invalid_input` (an
  unsafe key, a key under one of Superbee's own record folders or a reserved file, an invalid content type, a body over the host's `blobWriteBytes` or 16 MiB, or a held
  identity reused for another write), `scope_mismatch` (a held write, or a reused `requestId`, recorded
  for another origin or sync prefix) or `unsettled_write` (an earlier write of the same key in the bundle is still
  unsettled: settle or forget it first). Nothing was sent for a client-named refusal.
- `{ status: "held", deletions, baseline }`: the host holds this mass delete (`428
  deletions_held`). Nothing was applied. A person confirms the count, and
  `settleBlobWrite(requestId, { acceptDeletes })` with at least `deletions` sends it again; without
  `acceptDeletes` it stays held and nothing is sent, and with fewer it throws
  `HostedBlobDeletionsNotAccepted`, sending nothing. `deleteBlob(..., { acceptDeletes })` sends the
  confirmation with the first attempt.
- `{ status: "unknown" }`: the host may or may not hold the write.

Every result names its `requestId`, `key` and `operation`.

**The capability gate.** A blob write needs the bundle's `blobWrites: "allowed"` and its
`blobWriteBytes` bound, from the same held capabilities answer `write` uses. When the host serves
the bundle no blob writes (an older host's answer reads as refused), `writeBlob` and `deleteBlob`
throw `HostedBlobWritesNotServed`, a `HostedRouteNotServed` (`isRouteNotServed` is true), before
anything is journaled or sent. This differs from `write()`, which answers a bundle without writes
with the result `refused: read_only`: the blob routes are a newer capability a caller probes for, as
it probes for any route a host may lack. The checks a send would otherwise fail (the capability, the
byte bound, the key and the content type) all run against that one answer before the write is
journaled, and the delivery is handed the same answer, so the two cannot disagree.

**Exactly once, never resent after it may have left.** Each blob write is journaled under one
request identity (with the client's binding, the bundle and workspace and the bytes), durably
claimed, then sent once. After an unclear answer the client looks the identity up on the host
(`/outcome`, under the binding recorded with the write) and reports what the host recorded. Unlike a
document write, an `absent` lookup is never permission to send again: once an attempt may have left,
a blob write is only ever looked up. A send proven never to have left (the credential provider
failed or was denied, the signal was already aborted, the identity was malformed, a local check
failed) is rolled back instead: `writeBlob` throws `HostedBlobWriteNotSent` with its `requestId` and
`reason`, and the write stays held and resendable (`held: true`), so `settleBlobWrite` or the same
`writeBlob` call (same `requestId`, same input) sends it. A transport failure after the request was
handed to the carrier is `unknown`.

**Recovery.** `heldBlobWrites()` lists every unsettled blob write (`requestId`, `bundleId`,
`workspace`, `key`, `operation`, `state`, `attempts`, `resendable`, `hold`, `createdAt`) and sweeps any
settled one a crash left behind.

- `lookupBlobWrite(requestId)` makes one outcome lookup and never sends. A write never sent (or
  proven not applied) answers `{ status: "pending" }` without a request, and a held delete `held`.
- `settleBlobWrite(requestId, { acceptDeletes? })` submits the write when its state is pending or
  unknown and every attempt is proven not applied (`attempts === notAppliedThrough`); otherwise it
  only looks it up, and an absent lookup is `unknown`.
- `forgetBlobWrite(requestId)` drops an `unknown` write once one fresh lookup answers `absent`,
  returning `{ status: "forgotten" }`. **The earlier delivery may still commit**; the host's
  compare-and-swap is what keeps a later write from losing that update. Any other record is
  `{ status: "kept", reason: "not_unknown" }` (settle an `in_flight` one first), a lookup that fails,
  is refused or is malformed is `kept` with `lookup_unavailable`, and a lookup that finds the outcome
  settles the write instead. A forgotten identity is no longer held, so `writeBlob` with that same
  `requestId` journals and uploads it again under that identity. That is safe: the host answers a
  delivery it recorded under the identity with the recorded result, and one it did not record is
  checked against the expected pin like any write.

All three answer `{ status: "unrecorded", requestId }` when the journal holds no blob write under the
identity. A reused `requestId` with the same input resumes (settles) the held write; with different
input it is `refused: invalid_input` and nothing is admitted. Calls are serialized per request
identity and per key (the journal's guard covers a key across bundles), so concurrent calls of one
client never trip each other.

```ts
// A service restarting after a crash: settle what it held, forgetting only proven-absent unknowns.
for (const held of await client.heldBlobWrites()) {
  const settled = await client.settleBlobWrite(held.requestId);
  if (settled.status === "unknown") console.warn(`blob write ${held.requestId} is still unknown`); // forgetBlobWrite once you choose to move on
}
```

**Reads.** `readBlob(bundleId, key, { pin })` requires the pin: it reads exactly that version and
content type, verifies length, digest and type, and answers null when the key is no longer at the pin
(the host's `409`). `blobHead(bundleId, key)` is the explicit lookup of one head (or null), and
`blobHeads(bundleId)` the whole listing; both read the full verified listing (up to 10,000 heads in
4 MiB pages), since the host has no single-key head route yet.

**Keys.** `isOrdinaryBlobKey` is the one key policy every blob writer uses, this client and the
CLI's checkout sync alike: a safe key that is not a reserved file (`index.md`, `log.md`) and does not
sit under one of Superbee's own folders (`OWNED_BLOB_ROOTS`, derived from the bundle sections below:
`views/`, `pages/`, their registries, `conventions/`, `recipes/`, `references/`, `connectors/`,
`sites/`, `promotions/` and `_superbee/`, compared case-insensitively). Any other key is refused
`invalid_input` before any request.

**Aborts.** A `signal` aborted before the write is admitted throws its reason and journals nothing;
that includes an abort while the capabilities are still being read, so a hung credential provider
never holds the call (or its key) past the caller's abort. Once admitted, a write is held until it
settles, and an abort before its send leaves it resendable (`HostedBlobWriteNotSent`).

**Journal.** The default blob journal is in memory (`createMemoryBlobJournal`), owned by the client.
Give a blob journal to one client (its `within` clients share it). Two clients over one journal
coordinate only through its per-key guard: concurrent writes of different identities still settle,
but two calls on the same request identity from both clients can fail with a raw journal conflict.
Pass `blobJournal` to keep blob writes across restarts: in Node, `openHostedClientJournal(...).blobs`
(below). `driveJournaledBlob(journal, context, requestId, mode)` is the owner of the journaled
sequence (admit, claim, deliver, persist, retire) for a caller with its own journal and premises; its
`premises.snapshot(key, step)` returns each transaction's guard plus the caller's own metadata
changes, checked atomically with it.

**Limitations.**

- Lookups currently need `blobWrites`: a grant downgraded to read-only cannot settle its earlier
  blob writes until the host authorizes the outcome route on its own (a hosted follow-up).
- A lookup across principals is unverified: a new token of the same principal finds its outcomes
  (the binding travels in the journal), but what another principal's lookup gets is not yet proven.
- Every journal record of a write carries its bytes, and each transaction validates the record.
  Validation is cached per payload, so a write costs about 0.17 s per MiB in Node (3 MiB about
  0.5 s, 16 MiB about 2.6 s, measured with the in-memory journal); without the cache it was about
  1.7 s per MiB (16 MiB about 28 s). The first validation of a payload still runs on the caller's
  thread in one slice, about 1.2 s for 16 MiB.

### Inbox

`createHostedInbox(client, { tenantId })` is a person's hosted inbox in one workspace, over the
same client (its credential, deadline and abort; a `within` client serves too). It reaches the
attention routes, `POST <prefix>/attention/<operationId>`, and names the workspace in the
`Superbee-Workspace` header on every request, since a sync sign-in spans all of the person's
workspaces. Notifications are a hosted capability: a host without these routes answers
`HostedRouteNotServed`, and nothing here emulates a local inbox.

```ts
import { createHostedInbox } from "@superbee/cli/hosted-client";

const identity = await client.whoami();
const inbox = createHostedInbox(client, { tenantId: identity.tenantIds[0]!, via: "my-agent" });
const receipt = await inbox.request({ recipient: { kind: "principal", principalId: identity.principalId }, kind: "needs_input", note: "Ready for you" });
const page = await inbox.list({ threadId: receipt.threadId, afterSeq: 0 });
```

The methods are `list`, `threads`, `summary`, `get` (does not mark read), `open` (marks read),
`ack` (at the revision read), `request` (send) and `cancel` (withdraw your own send), with the
open contract's shapes (`InboxEntry`, `InboxThread`, `AttentionReceipt` and the inputs). A
recipient is a principal id; to notify yourself, use `whoami().principalId`. A document target
names `whoami().targetAuthorityKey` as its `authorityKey` and the document's current version; a
host that reports no key (the field is absent, as on every `/sync/v1` host today) cannot take one yet.

`request` mints one UUIDv7 ticket per send (or takes the one you pass). When an answer is lost or
the host marks its refusal retryable, it sends the same body under the same ticket again
(`sendAttempts`, default 3), which the host answers as a replay of the first send, never as a second
item. A send still unclear after that throws `HostedAttentionOutcomeUnknown` with its `ticket`:
`request({ ...input, ticket })` within 24 hours settles it. Refusals are
`HostedAttentionRefusal` (a `RemoteError`) with the catalog's `code` (`attention_disabled`,
`not_found`, `target_unavailable`, `target_unsupported`, `quota_exceeded`, `request_conflict`,
`version_conflict`, `ticket_expired` with `serverTime`, `workspace_not_available` and the rest),
`retryable`, and a message in this client's words: the host's message and hint are never repeated.

### Durable intent store (Node only)

`openHostedClientJournal` from `@superbee/cli/hosted-client` is a durable `intentStore`, and its
`blobs` a durable `blobJournal`, so a short-lived process that exits with a write `unknown` can recover
it after a restart.

```ts
import { createHostedClient, openHostedClientJournal } from "@superbee/cli/hosted-client";

const journal = await openHostedClientJournal({ directory: path.join(stateDir, "superbee-writes") });
const client = createHostedClient({ target, credentials, intentStore: journal, blobJournal: journal.blobs });
for (const held of await client.heldWrites()) await client.settleWrite(held.requestId);
for (const held of await client.heldBlobWrites()) await client.settleBlobWrite(held.requestId);
// ... writes ...
await journal.close();
```

The journal is a `FileJournaledBackend` directory: an fsynced, checksummed log with snapshot
compaction. Its on-disk format is a supported compatibility promise: a format bump ships a reader
for every earlier layout, and an older reader refuses a newer store with `FileJournalFormatError`
rather than misreading it. The current format is 3 (see `JOURNALED-BACKENDS.md`). Each unsettled write is one metadata row, `hosted-client.write.<requestId>`,
holding the whole document and the binding it was sent under, so a new process with a new token
looks it up exactly as the first would have. A settled write is removed. Each unsettled blob write is
one row of the backend's own blob intent family, with its bytes, under the same transition rules as
the in-memory journal; a settled one is retired, and since every record of a blob write carries its
bytes, retiring or forgetting one compacts the store once its log or snapshot is past 1 MiB. Metadata
a blob write carries may not name the journal's own rows (`hosted-client.*`) or a checkout's
blob-sync state.

- **Ownership.** Open takes an exclusive same-user lock on the directory until `close()`. Another
  process waits `lock.waitMs` (default 5,000 ms) and then gets `FilesystemMutationLockError`. A
  lock left by a process that died on this host is reclaimed.
- **Local file system only.** The lock lives in a per-user runtime directory on this host, so it
  cannot exclude a process on another host. Keep the journal on a local disk, never on NFS, SMB
  or another shared mount. Open does not detect a network mount; this is the operator's rule.
- **Privacy.** The journal holds whole documents. A directory open creates is mode 0700, and its
  files 0600. On POSIX, an existing directory that is a symbolic link, is owned by another user,
  or grants its group or others any permission, is refused as `HostedClientJournalError`
  `JOURNAL_DIRECTORY_NOT_PRIVATE`. The check runs again once the lock is held, and a directory
  replaced in between is refused too. The directory is the journal's alone: an existing one may
  hold only `store.log`, `store.snapshot` and `store.snapshot.tmp`, and any other entry (an
  operating system's `.DS_Store` included) is refused as `JOURNAL_NOT_HOSTED_CLIENT`, as is a
  `store.log` that is not a journal's log, and a store file that is a symbolic link, a
  directory, has more than one link, or (on POSIX) belongs to another user. The listing and the
  files are checked again under the lock. Another process of the same user changing the
  directory while it opens is out of scope: in that window the open can truncate a torn or
  foreign log tail.
- **Marker.** A new journal records `hosted-client.journal = { schemaVersion: 1 }` in its first
  transaction. Open refuses, as `JOURNAL_NOT_HOSTED_CLIENT`, a store with rows but no marker or one
  holding documents, blob files or a checkout's blob-sync state, so it is never pointed at a CLI
  checkout store. A marked journal holding blob write intents is its own and reopens. A marker of another schema is `JOURNAL_SCHEMA_UNSUPPORTED`. Open decides on a read-only
  pass first, so a refused directory's files are left byte for byte. A crash before the marker
  lands leaves an empty store, which the next open marks.
- **Size.** Once the store is adopted, the log is compacted into the snapshot whenever it grows past the greater of 1 MiB
  (`HOSTED_CLIENT_JOURNAL_COMPACT_FLOOR_BYTES`) and twice the last snapshot, so steady writing keeps
  it near 1 MiB. The snapshot, which holds every write still unsettled, and any one transaction are
  bounded at 256 MiB. A write that would pass that bound is refused before anything is recorded,
  and its `write` throws. Unsettled writes count toward the bound until `settleWrite` resolves them.
- **Ordering.** Unlike the in-memory store, each call takes effect when its asynchronous steps
  complete, so unawaited overlapping calls on one request identity can land out of call order.
  Await each call before the next, as the client does.
- **Damage.** `FileJournalCorruptError` (a damaged record before the log's end or a damaged
  snapshot) and `FileJournalFormatError` (a newer format) refuse the open and change no file. A torn
  final record, which was never acknowledged, is truncated. Nothing is repaired automatically:
  moving the directory aside starts an empty journal and loses the writes it held, which can then
  be settled only by reading the documents on the host.

### Export download (Node only)

`downloadExport` downloads a Hosted bundle's portable export and verifies it with Core's Node
archive implementation.

```ts
import { bearerCredentials, createHostedClient, downloadExport, EXPORT_WINDOW_MS } from "@superbee/cli/hosted-client";
import { materializeExport } from "@superbee/core/portable-export";

const client = createHostedClient({ target, credentials: bearerCredentials(getToken), deadlineMs: EXPORT_WINDOW_MS });
const verified = await downloadExport(client, "team.notes", { signal });
const folder = await materializeExport(verified, parentDirectory);
```

`downloadExport(client, bundleId, { signal })` returns a `VerifiedExport`: every document,
reserved file and blob at the bundle's latest confirmed revision, read whole and checked against
the host's digest manifests. It writes nothing. A stopped, tampered or oversized export never
becomes a result; placing the files is the caller's (`materializeExport`, or its own staging). It
reads a paged export one page at a time and joins the pages. On a host from before paging it reads
the whole archive. A bundle that changes between pages is read again from its first page, up to
three attempts, and a busy or stopped page is asked for once more. Create the client with
`deadlineMs: EXPORT_WINDOW_MS` (60 s), the host's export window; the default 15 s can cut a large
bundle. A `within(slug)` client names the bundle in that workspace.

For a private snapshot, pass `reuse: { tenantId, read }` in the options. `read(path, sha256)`
returns a promise for the original bytes or `undefined`. Scope the reader to the configured origin,
workspace and bundle. Use an immutable private tree, refuse symlinks, bound each read and never
treat the callback as an authorization check. Errors from the reader stop the download.

The client first requests the current authorized inventory. Core validates its source and paths
before calling the reader. Missing or mismatched bytes are downloaded in selected pages. With
all bytes present, only the inventory travels. Movement restarts from a fresh inventory. Only
an initial HTTP 400 `invalid_input` on the inventory request enables legacy full download.
Without `reuse`, the ordinary export requests are unchanged.

The bundled `superbee/portable-export` also exports `downloadExport`, `incrementalExportVersion`
(currently 1) and `EXPORT_WINDOW_MS`. Pass your existing workspace client. Use that same module’s
`exportProvenance` and `materializeExport` for its returned handle.

Failures are typed:

- `HostedCarrierError`, `HostedRouteNotServed` (a host without the export route) and
  `RemoteError` (the host's refusal: `bundle_not_found`, `result_too_large`, `validation_failed`,
  an unauthenticated bearer and so on), as for the rest of the client.
- `ExportArchiveError` (`problem`): the verifier refused the archive. `incomplete` means the host
  stopped it, and the same request may succeed.
- `HostedExportError` (`problem`): `stopped` (the answer's body failed part way), `too_large`
  (past `MAX_EXPORT_BYTES`) or `source_changed` (the bundle kept changing between pages).
- The signal's reason, once `signal` or the client's own signal aborts.
