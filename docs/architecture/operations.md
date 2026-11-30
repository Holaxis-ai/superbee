# Operations

An operation is one thing a caller can ask of a bundle, such as reading a document. The
operations layer (`packages/operations`, `@superbee/operations`) holds each operation once, so
every door that offers it gives the same answer.

## Layers

| Layer | Where | Knows about |
|---|---|---|
| Engine | `@superbee/core` | Files, Kinds, links, validation |
| Operations | `@superbee/operations` | Each operation's id, input and answer schemas, refusal codes, bounds, and the code that runs it |
| Ports | Handed to operations by a door | What an operation may touch. Today one member: `store`, Core's `StorageBackend` |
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
4. **Search is a port.** When search moves here it arrives as a port a door hands in, like the
   store. It is named now so no operation grows its own index.

## The pieces

- `OperationContract`: `id`, `input` and `data` (strict zod objects), `refusals` (every code it
  can give, in wire order), `maximumInputBytes` and `maximumOutputBytes`. `defineContract()`
  checks one when its module loads.
- `Operation`: a contract plus `run(ports, input, context)`. `defineOperation(contract, run)`.
- Entry points: `@superbee/operations/contracts` carries contracts, schemas, envelopes and the two
  generators with no engine code, so a browser client can validate and advertise without Core's
  engine. `@superbee/operations` adds the operations and the runner.
- `runOperation(operation, input, ports, context)`: bounds and parses the input, runs, checks the
  answer against `data`, bounds the canonical JSON of the whole answer, maps engine errors
  (`engineRefusal`) to refusal codes, and builds the envelope. It never throws.
- `answerSchema(operation, door?)`: the envelope schema, bare or with a door's additions.
- `jsonSchema(schema)`: the one JSON Schema generator. Its output is wire.

## Adding an operation

1. Write the tests first: the exact answer bytes over `MemoryBackend`, each refusal, the bound,
   and, for an operation that already has a door, its JSON Schema against what that door
   advertises today.
2. Add `src/<area>-<verb>-contract.ts` with `defineContract({...})`, and `src/<area>-<verb>.ts`
   with `defineOperation(contract, run)`. `run` calls Core; refuse by throwing Core's errors, and
   call `checkActive(context)` between long steps.
3. If it needs to touch something besides the store, add one narrowly typed member to
   `OperationPorts` and say which doors can provide it. Do not widen `StorageBackend` for it.
4. If it can give a refusal the package does not have yet, add the code to `REFUSAL_CODES` in its
   wire position, with its message.
5. Export the contract from `src/contracts.ts` and the operation from `src/index.ts`.

There is no registry here. A door lists the operations it offers.

## How a door adds its own keys

The definition stays as it is; a door composes around it with plain zod.

```ts
import { z } from "zod";
import { answerSchema, documentsReadContract as documentsRead, jsonSchema } from "@superbee/operations/contracts";

// A key the door needs first, then the bare input.
const input = z.object({ bundleId, ...documentsRead.input.shape }).strict();
// The bare data first, then the door's own answer keys.
const data = z.object({ ...documentsRead.data.shape, readSnapshot: snapshot.optional() }).strict();
// The door's whole refusal list, in its wire order. It must keep the operation's own.
const answer = answerSchema(documentsRead, { data, refusals: DOOR_REFUSALS });

advertise({ input: jsonSchema(input), answer: jsonSchema(answer) });
```

At run time the door parses its own keys, admits the caller, scopes the store, then either calls
`runOperation(documentsRead, { documentId }, { store }, context)` and adds its keys to `data`, or
calls `documentsRead.run` inside its own pipeline and maps failures with `engineRefusal`.
