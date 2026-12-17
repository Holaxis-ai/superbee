---
type: Reference
title: Bundle View authoring
protocol: v0+v1
timestamp: "2026-09-15T00:00:00.000Z"
---

# Bundle View authoring

Author **one durable View** for every host: a self-contained, responsive HTML blob under `views/...`
plus a `type: View` registry doc under `views-registry/...`. The local web shell, the MCP host, a
published Portal artifact and the hosted workspace all launch the same registry id, exact HTML
bytes, access declaration and bridge contract. The host chooses the available size and may offer
expansion; do not create separate inline, expanded, web or MCP implementations.

The protocol a View speaks is owned by one document in the Superbee repository:
`docs/VIEW-PROTOCOL.md` (https://github.com/Holaxis-ai/superbee/blob/main/docs/VIEW-PROTOCOL.md).
It holds the exact message shapes, the `field` filter grammar, what `open` means, the host
descriptor and capability registry, conformance levels, limits and the error table. This reference
is the short bundle-installed companion: enough to build a View from a bundle, with a copy of the
reference client. When the two disagree, the protocol document wins. It travels with portable
View-bearing recipes, so authoring does not depend on an agent-harness skill.

Legacy `Page` and `bridge` are retired authoring names. Use `type: View` and `access`.
Legacy wire names such as `open-page` remain stable. To rename types and fields in an existing
bundle, check out and build Superbee at `v0.4.3`, then start with the
[tagged migration script](https://github.com/Holaxis-ai/superbee/blob/v0.4.3/scripts/migrate-legacy-view-names.mjs)
in dry-run mode: `node scripts/migrate-legacy-view-names.mjs --dir <bundle-root> --dry-run`.

## Trust model

The View runs in an opaque-origin, script-only sandbox with `connect-src 'none'`. It never receives
a credential, session token or data endpoint; its only channel to bundle data is `postMessage` to
the shell, which validates every request before touching bundle data. Approving a View means
approving its exact bytes and declared access; changed bytes or expanded access ask again. Approve
only a View whose source or author you trust. A View that declares `bundle-propose` may ask the
trusted shell to prepare one v1 scalar-field action; only the human's shell-native Apply choice
authorizes the write.

## Opening a local View

Use `superbee view open <viewId>` for an exact registered View in the selected local bundle;
`--dir` and the resolved `--actor` select its managed UI authority. Use `show_view` in a supported
MCP Apps host. These entry points establish their own host context; do not fabricate a bare View
URL or copy a reusable session token into a link.

For a fresh embedded browser, `superbee view open <viewId> --no-open --json` prepares a private
`browser_launch.url`. Navigate the selected browser to that exact returned URL. The handoff is
one-use and expires after 60 seconds: never share or log it. Its ordinary `url` field is a
credential-free destination, useful only in a browser that already has the right local session.
After expiry or ambiguous redemption, request a fresh handoff instead of replaying the old one.

The handoff establishes the existing session for the entire selected local UI authority, not
only this View. It does not approve execution, change the actor or bypass the normal approval of
exact View bytes and access. `handoff_prepared` and `open_requested` do not prove rendering; verify
the result in the receiving browser. Run `superbee view open --help` for current options.

## The requests

Every request carries `bridge: "v0"` (or `"v1"` for `read-versioned` and `action.propose`), an
`id`, and a `type`; the reply echoes the id as `"<type>:result"` or `"error"` with a code. The
client below wraps all of them.

| request | ask | answer |
| --- | --- | --- |
| `hello` | who is hosting me | `{ bundle: { root, name }, mode, protocol, grant, host: { kind, capabilities, limits } }` |
| `query` | `{ type?, prefix?, field?, open?, limit?, order? }` | `{ rows: [{ id, version, frontmatter }], count, more? }` |
| `read` | `docId` | `{ id, frontmatter, body }` |
| `read-versioned` | `docId` | `{ doc, version }` |
| `render-document` | `docId` | `{ document: { id, version }, html, bounded }` |
| `edges-page` | `{ from?, to?, text?, after?, titles? }` | `{ edges: [{ from, to, text }], next?, titles? }` |
| `edges` | `{ from?, to?, text? }` | `{ edges: [{ from, to, text }], count }` |
| `graph` | `includeBodies?` | `{ okfVersion, documents, relationships, counts }` |
| `subscribe` | none | `{ ok: true }`, then `change` events |
| `host` | `capability, input?` | `{ capability, output }` or `FORBIDDEN` |
| `open-page` | `views-registry/...` id | none; fire-and-forget shell navigation |

`hello.result.grant` is `"read"` for `bundle-read` and `"propose"` for `bundle-propose`. Read
`hello.result.host.capabilities` to learn what this host honors (for example `query.field-or`,
`query.open`, `edges`, `graph`, `subscribe-deltas`) instead of assuming; every host refuses what it
does not offer with an error (`FORBIDDEN` for request types, `USAGE` for query params), never
silently.

When the host declares `edges-page`, `Bridge.edgesPage({ from: "tasks/", titles: "to" })`
returns links in source id then written order and the available destination titles keyed by id.
Check `Object.hasOwn(page.titles, id)` before reading a title. Use `"from"` for source titles
or omit `titles` for links alone. Repeat the same request with `after: page.next` until `next` is
absent. Restart after edits. The original `edges` still returns a complete sorted result or refuses.

Hosts differ in how many rows a `query` returns. Pass `limit: 0` to mean "up to this host's
ceiling" and read the ceiling from `hello.result.host.limits.query`; a fixed larger `limit` is
refused with `USAGE` on a host with a lower ceiling. When `result.more` is true or `result.count` is
above `result.rows.length`, the result was cut short: show a visible note such as "showing the
first N" instead of presenting it as complete. An older host, or one without `query.count`, may
send neither, so there `rows.length` equal to the `limit` you asked for (or `limits.query` for
`limit: 0`) is the only signal, and it gets the same note.

A `read` or `read-versioned` of a missing document answers `NOT_FOUND`. Older hosts answer
`RUNTIME`, so a View that must run on them treats `RUNTIME` from `read` as possibly missing.

Query rows come in canonical id order. On a host that declares `query.newest`, pass
`order: "newest"` to get CLI `list` order instead (newest `generated.at` or `timestamp` first, rows
without a usable time last); the cap then keeps the most recently changed rows. A host without
`query.newest` answers `order` with `USAGE`, so check the capability first and fall back.

Use `render-document` for canonical Markdown presentation: the returned `html` is inert markup
whose internal links carry `data-aslite-doc-id`. Style it inside the View and insert it unmodified;
do not ship another Markdown parser.

`change` events are a signal to re-query, never full state. `Bridge.watch(refresh)` subscribes
before the first snapshot, batches events, never overlaps refreshes, and works the same on a host
that pushes real deltas and on one that only nudges.

## `access`

The registry doc's `access` field decides whether the shell answers this View's bridge requests at
all, and the shell, not the View, enforces it:

- `access: bundle-read`: a **data view**. The read requests above are answered.
- `access: bundle-propose`: an **interactive view**. The same reads plus the narrow v1 proposal,
  each proposal confirmed in trusted shell chrome. Start the shell with `superbee ui --actor <name>`
  (or set `SUPERBEE_ACTOR`) to enable proposals.
- `access: none`: a **content view**. Every bundle-data request answers `FORBIDDEN` before any
  bundle data is touched. It may still use `open-page` navigation.
- A legacy registry doc declaring only `bridge` resolves to `access: none`. Use `access` to
  declare what the View may request.
- The `View` convention declares `access` REQUIRED. At runtime the shell still fails closed for a
  doc the convention did not govern: absent, malformed or any other value is treated as
  `access: none`.

The launcher groups Views by this field: "Dashboards" for `bundle-read`, "Interactive" for
`bundle-propose`, and "Documents" for `none`.

## Authoring a view

Start from a working installed View when possible, then adapt it responsively for the space the
host provides. Keep data selection bounded and show empty, partial, over-limit and unavailable
states.

```sh
superbee blobs --prefix views/
superbee pull --doc-key views/roadmap.html --out my-view.html
```

Keep HTML, CSS and JavaScript self-contained with no external hosts. A data View embeds the bridge
client below. A content View (`access: none`) may use only `openPage`; bundle-data calls return
`FORBIDDEN`.

Install the HTML blob and its registry entry:

```sh
superbee promote my-view.html --doc-key views/my-view.html
superbee new "View" my-view \
  --title "My view" \
  --entry views/my-view.html \
  --access bundle-read \
  --description "A live view of this bundle."
superbee ui --open
```

`new "View" my-view` applies the View Kind's declared `views-registry/` path. Use `access: none`
for a static report or diagram. Re-promoting the HTML updates the open View; the shell reloads it
with a fresh nonce. If the bundle does not yet declare the View Kind, install its View-bearing
recipe or promote the supplied `conventions/view.md` once before creating the registry entry.

On a hosted bundle (a folder made by `superbee checkout`), sync never sends `views/` or
`views-registry/`, so add a View on the host instead: write the page as `views/<name>.html` in the
checkout, then run `superbee view create <name> --title "<title>"` (optionally `--description` and
`--file`). The host creates the registry entry and the page together, and the View is listed in the
workspace at once; `superbee sync` then pulls the registry entry into the checkout. Adding a View
changes the bundle's model, so it needs that permission on the bundle. `--access` takes only
`bundle-read` (the default) or `none`. Change the page afterwards with `superbee view update`.

Verify the same registered id in both surfaces: open it with `superbee ui`, then have an MCP-capable
desktop list and show that View. Confirm narrow and expanded layouts without changing the source.
A View never has to send `hello` to prove it loaded, but it should send it once at start to learn
its host (see "Sizing, title and theme" below).

## The bridge client (embedded copy)

A byte-for-byte copy of the reference client in `docs/VIEW-PROTOCOL.md`.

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

Compose and style the trusted fragment inside the View; do not rewrite or concatenate its HTML:

```js
async function showDocument(docId) {
  var rendered = await Bridge.renderDocument(docId);
  documentPanel.innerHTML = rendered.html;
}
documentPanel.addEventListener("click", function (event) {
  var target = event.target instanceof Element ? event.target.closest("[data-aslite-doc-id]") : null;
  if (target) void showDocument(target.getAttribute("data-aslite-doc-id"));
});
```

A live view supplies only its domain snapshot and render work:

```js
Bridge.watch(async function (events) {
  var result = await Bridge.query({ type: "Task" });
  render(result.rows, events);
}).catch(showStartupError);
```

## Sizing, title and theme

Send `hello` once at start, even from a View that reads no data, and lay out from its `host`. The
OSS shell counts `hello` as a data request and refuses it with `FORBIDDEN` for `access: none`; a
host that embeds Views as pages may answer it for any launch. Treat a refusal, or a reply without
`host.frame`, as a plain page: keep your own heading and colors and let the page scroll.

- `host.frame.title === "host"`: the host printed the View's name; hide your own top heading.
- `host.theme`: optional; adopt its `scheme` and tokens, or keep your own look.

Pick one sizing mode by what the View is:

- **Report your height**: content that reads top to bottom with no overlays of its own (lists,
  tables, dashboards). The host page scrolls, not the View, until the frame reaches `maxHeight`;
  past that the View scrolls inside it. When `host.frame` is present and `host.capabilities`
  includes `frame.resize`, report the body's height whenever it changes; without the capability
  the View sits in the host's window and scrolls as an ordinary page.
- **Keep the window**: canvases that pan or zoom (diagrams, maps, boards) and any View that opens
  its own modal dialog or overlay. Never call `frame.resize`. In a content-sized frame the
  viewport is the whole tall frame, so a modal centers far from where the person is looking and
  `vh` means the frame's height; when the host offers `record.open`, ask it to open the record
  (`Bridge.host("record.open", { documentId: id })`) instead of drawing your own reader.

Report your height. The reported height is the body's own box, so space the page with padding on
the body, not margin. A content View's `start` draws without `Bridge.watch`.

```html
<style>
  body { margin: 0; padding: 16px; }
</style>
<script>
// after the bridge client:
function start() { return Bridge.watch(refresh); }
function showStartupError() { document.body.textContent = "This view could not load."; }
var reported = -1;
function reportHeight() {
  // The body's height, not the document's: the document follows the frame and never shrinks.
  var height = Math.ceil(document.body.getBoundingClientRect().height);
  if (height === reported) return;
  reported = height; // the reply echoes the applied height; never report from it
  Bridge.host("frame.resize", { height: height }).catch(function () {});
}
Bridge.hello().then(function (hello) {
  var d = (hello && hello.host) || {};
  var caps = Array.isArray(d.capabilities) ? d.capabilities : [];
  var title = document.getElementById("title");
  if (title && d.frame && d.frame.title === "host") title.hidden = true;
  var scheme = d.theme && d.theme.scheme;
  if (scheme === "light" || scheme === "dark") document.documentElement.setAttribute("data-scheme", scheme);
  if (d.frame && caps.indexOf("frame.resize") >= 0 && window.ResizeObserver) {
    new ResizeObserver(reportHeight).observe(document.body);
  }
}, function () { /* no host descriptor: a plain page */ }).then(start).catch(showStartupError);
</script>
```

Keep the window: a column that fills the frame, with exactly one scroll container. Keep the header
to one or two lines; a header taller than a small frame makes the document scroll as well.

```html
<style>
  html, body { height: 100%; margin: 0; }
  body { display: flex; flex-direction: column; }
  header, footer { flex: none; }
  main { flex: 1; min-height: 0; overflow: auto; }
</style>
<header><h1 id="title">My diagram</h1></header>
<main id="canvas"></main>
<script>
  // after the bridge client, with start and showStartupError as above; never frame.resize:
  Bridge.hello().then(function (hello) {
    var d = (hello && hello.host) || {};
    var title = document.getElementById("title");
    if (title && d.frame && d.frame.title === "host") title.hidden = true;
  }, function () {}).then(start).catch(showStartupError);
</script>
```

Do not:

- guess the host's chrome with `calc(100vh - Npx)` or any other pixel offset;
- wrap a report-your-height page in a second scroll container, a `100vh` layout or a
  `vh`-sized `overflow: auto` box: the body's height must follow its content;
- report again from the height the host echoed back;
- mix modes: report a height or keep the window, never both.

Check the View in a host at desktop and phone widths and confirm there is one scrollbar; test in a
visible window, because a frame in a hidden or background browser tab does not fire
`ResizeObserver`.

The seed views shipped beside this reference are working examples: `pulse.html` and `roadmap.html`
are `access: bundle-read` data views (`roadmap.html` exercises `edges` end to end), `about.html` is
an `access: none` content view, and `conformance/` is the fixture that exercises every request type
and reports one row per type.
