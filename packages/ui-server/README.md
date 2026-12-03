# `@superbee/ui-server`

Private workspace package for the loopback HTTP runtime behind `superbee ui`.

It owns the reusable listener, session checks, View nonce/CSP handling, the static View host that
mounts shell-fetched View bytes as sandboxed `blob:` frames, SSE hub, and bundle watcher. The shell
reads bundle content through one route, `POST /__ui/operations`, which runs the consumer's injected
read operations (`@superbee/operations`); nothing on this host writes a document outside a named,
confirmed View action. Consumers inject their asset table, bundle-display-name policy and the
operation runner. The package may depend only on Node built-ins, `@superbee/core` and
`@superbee/view-runtime`; it never imports CLI source.

The publishable CLI bundles this source into its single zero-runtime-dependency artifact. The
browser UI's restart E2E consumes the same typed `bootUiServer` boundary directly.
