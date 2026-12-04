# @superbee/server

The Superbee [wire protocol](https://github.com/Holaxis-ai/superbee/blob/main/docs/WIRE-PROTOCOL.md)
v0 as a Web-standard router: a function from `Request` to `Promise<Response>` that maps HTTP
requests onto a bundle's storage backend. It contains no format logic of its own; writes go through
`@superbee/core`, which enforces the Open Knowledge Format rules.

This private workspace supplies the reference router for the wire protocol and client contract
tests. To use Superbee, install the CLI with `npm install -g superbee`.

## Entry points

| Entry | What it holds |
| --- | --- |
| `@superbee/server/router` | `createRouter`, the route table and request resolution |
| `@superbee/server/operation-outcomes` | `MemoryOperationOutcomeStore`, a reference in-memory store of write outcomes, behind the `Idempotency-Key` header |
| `@superbee/server` | `WIRE_ENDPOINTS`, `MemoryOperationOutcomeStore` and their types |

## Security boundary

Test hosts supply a context resolver. The wire protocol requires the resolver to authenticate and
authorize each request and return a backend bound to one bundle and the attribution to record.
The router ignores client-supplied `X-Actor` and `X-Agent` headers.

The [wire protocol](https://github.com/Holaxis-ai/superbee/blob/main/docs/WIRE-PROTOCOL.md) lists
every endpoint and its guarantees.

## License

Apache-2.0
