# @superbee/operations

Superbee operations, each defined once: its id, input and answer schemas, refusal codes, size
limits, and the code that runs it. Every door that offers an operation (a CLI, an MCP server, the
View bridge, a hosted service) calls the same code, so callers get the same answer everywhere.

- `@superbee/core` is the engine: files, Kinds, links, validation.
- `@superbee/operations` runs on top of Core, over ports a door hands in (today, one `store`).
- Doors handle transport and decide who is calling and what they may touch.
- This package never decides who is allowed; the door does that before it calls an operation.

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

## More

The layers, boundary rules and run steps are described in
[docs/architecture/operations.md](https://github.com/Holaxis-ai/superbee/blob/main/docs/architecture/operations.md).
