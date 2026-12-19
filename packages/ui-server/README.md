# `@superbee/ui-server`

Private workspace package for the loopback HTTP runtime behind `superbee ui`.

It owns the reusable listener, session checks, View nonce/CSP handling, the static View host that
mounts shell-fetched View bytes as sandboxed `blob:` frames, SSE hub, and bundle watcher.
The runtime depends only on Node built-ins, `@superbee/core` and `@superbee/view-runtime`.
Consumers inject their asset table, bundle-display-name policy and read operations. Only a
named, confirmed View action can write documents.

- `POST /__ui/operations` forwards a named read and returns its operation envelope unchanged.
- `POST /__ui/listing` takes a Home request, link target IDs or a page cursor. A host with
  `selectInventory` admits the watcher's completed snapshot for Home or just the requested
  candidates for titles. Home caches the grouping for one revision and rechecks admission
  even on an unchanged poll. Only opt in when visibility is stable within that revision.
  Without this callback or a completed snapshot, the browser walks ordinary query pages,
  checking the revision and applying a fresh deadline on each request.

The publishable CLI bundles this source into its single zero-runtime-dependency artifact. The
browser UI's restart E2E consumes the same typed `bootUiServer` boundary directly.
