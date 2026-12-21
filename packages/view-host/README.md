# Superbee View host

The browser-safe host side of the Superbee View protocol (`docs/VIEW-PROTOCOL.md`), for a page
that runs a View in a sandboxed frame. Its one runtime dependency is `@superbee/core`.

**Do I need this?** Install it only to build an app that runs Superbee Views. To use Superbee itself, install the CLI instead:
`npm install -g superbee`. Every Superbee package shares one version number.

| Entry | What it holds |
| --- | --- |
| `@superbee/view-host/view-bridge-host` | `createViewBridgeHost`: the browser's shell (frame transport, admission, `hello`) around the shared requests, running each operation through the page's `execute` callback |
| `@superbee/view-host/view-requests` | The one implementation of a View's requests: the request grammar and the answer to `query`, `read`, `read-versioned`, `render-document`, `edges`, `edges-page`, `relationships` and `graph`, reached only through a "run this operation" callback. The local View bridge in `@superbee/view-runtime` uses it too |
| `@superbee/view-host/action-bridge` | The v1 View action contract: message parsing and replies |
| `@superbee/view-host/action-preparation` | `prepareViewDocumentAction`: the host-neutral proposal policy over Core |
| `@superbee/view-host/view-frame` | `viewFrameHeaders` and `viewFramePolicy`: the response headers a View entry is served with |
| `@superbee/view-host/query-pages` | `readQueryPages`: how a View's `query` reads `documents.query.v1` a page at a time |
| `@superbee/view-host/edges-page` | `edgesReply`: how a View's `edges` is answered from one page of `documents.edges.v1` (every row or none, in from, to, text order) |
| `@superbee/view-host` | The host and the frame headers together |

```ts
import { createViewBridgeHost } from "@superbee/view-host";

const host = createViewBridgeHost(frame.contentWindow, { id: bundleId, name: bundleTitle }, execute, {
  operations: ["documents.read.v1", "documents.query.v1", "documents.relationships.v1", "documents.edges.v1"],
  invalidate: () => frame.remove(),
});
window.addEventListener("message", (event) => void host.receive(event));
```

| Request | Operation |
| --- | --- |
| `query` | `documents.query.v1` |
| `read`, `read-versioned`, `render-document` | `documents.read.v1` |
| `relationships` | `documents.relationships.v1` |
| `edges` | `documents.edges.v1` |
| `edges-page` | `documents.edges.v1` with `edgePages: true` and both edge and document reads available |
| `graph` | `bundles.graph.v1` |
| `action.propose` (v1) | the page's `proposeAction` |

`execute(operation, input, signal)` runs the operation on the person's behalf and answers its
result envelope, `{ ok: true, data }` or `{ ok: false, error: { code, message } }`. Every input
carries the host's fixed `bundleId`.

Set `edgePages: true` only when the connected operation supports cursors and endpoint titles.
Older servers can expose the same operation ID without supporting titles.

For an immutable publication, set `mode: "snapshot"`. A View then sees `mode: "snapshot"`,
`host.kind: "oss"` and a read grant. This mode rejects `documents.update.v1` and
`proposeAction` at creation and sends no refresh events. Omitting the option keeps the
hosted behavior.

The page must admit the exact registered entry and its digest before opening it. Give the
bridge only to a View admitted for bundle reads. Bind `execute` to the reviewed public
projection. Every record in that projection is readable, including records absent from
navigation. The mode itself never filters records or validates the entry.

## `query`: up to 500 rows, a page at a time

A View may ask for up to 500 rows (`limits.query` is 500; `limit` 0 or absent means 500, and 501
or more answers `USAGE`). `documents.query.v1` answers at most 100 a call, so one `query` is several
`execute` calls:

- In id order the host reads pages of at most 100 (`limit`), the first with `after: ""` and each
  later one with `after` set to the last id of the page before, until a page comes back short or
  the View's `limit` is reached. A 500-row answer is five calls.
- When the walk filled the `limit`, one more call (`count: true`, `after` the last id) counts the
  rest, so `count` is every match and `more: true` is set exactly when `count` is above the rows.
  A walk that ended short makes no count call.
- `order: "newest"` is one call of at most 100 rows, because the operation pages only in id order.
  Past 100 matches the reply is the newest 100, with the full `count` and `more: true`, whatever
  the `limit`.
- `field` with several values is sent as `fieldsAnyOf` (an OR), `progress_status` included, which
  the operation resolves through the Kind; `open: true` is sent as `open`. The host declares
  `query.count`, `query.field-or`, `query.newest` and `query.open`. Rows carry raw frontmatter, so
  it does not declare `query.kind-projection`.
- The calls are separate reads, not one snapshot. A document written between calls is answered at
  whichever version its page read, or missed when its id sorts before a page already read, and
  never answered twice. `count` is never below the rows answered.
- Any failing call (a refusal, a thrown error, lost access) fails the whole `query` with that
  error. The View never gets a partial list. `skipped` names each document the operation left out
  once, in id order.

`execute` is called up to six times per `query`, each checked against `admitted()` as a single
call is. The host declares in `hello` only the requests whose
operation the page offers and refuses the rest with `FORBIDDEN`. The page owns the frame, the
data source, authorization and any confirmation; the host owns parsing, limits, queuing and the
protocol's replies. It admits messages only from the frame it was given, at the opaque origin a
`sandbox="allow-scripts"` frame has.

## What the page must do itself

The host trusts the frame it was given, not what is loaded in it. A page that embeds a View is
safe only if it also does these:

- **Keep the frame on the View.** Send the embedding page with a `Content-Security-Policy` whose
  `frame-src` (and `child-src`) allow only the page's own origin. Without it a View can navigate
  its frame to another site, and that site then receives every answer and has the network.
- **Sandbox the frame with scripts only.** Embed the entry in `<iframe sandbox="allow-scripts">`.
  Never add `allow-same-origin`, `allow-popups` or `allow-top-navigation`.
- **Serve the entry with `viewFrameHeaders(pageOrigin)`.** Take `pageOrigin` from the page's own
  configuration, never from a request header.
- **Authorize in `execute`.** Check who is asking on every call; the host passes requests
  through and does not know the viewer. Run the operations' own input and output checks there:
  the host asks `documents.query.v1` for at most 100 rows a call and `documents.edges.v1` within
  its ceiling, but answers whatever `execute` returns, up to its reply size cap.

Install one `@superbee/core`. The package pins the Core released with it, at the same version;
`prepareViewDocumentAction` passes Core's typed errors through, and callers classify them by
class, which needs a single copy.

This package releases with every other public package from one `v<version>` tag on `main` through
`.github/workflows/release.yml`; its workspace `prepublishOnly` refuses a direct publish.
