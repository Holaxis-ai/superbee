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

- `OperationContract`: `id`; `input` and `data` (strict zod objects); `refusals` (every code it
  can give, the runner's included, in its own wire order); optional `messages` and `retryable`
  (the operation's own wording and retry table); optional `error` (keys a refusal carries after
  `code`, `message` and `retryable`, such as a write's state); `maximumInputBytes` and
  `maximumOutputBytes`. `defineContract()` checks one when its module loads.
- `Operation`: a contract plus `run(ports, input, context)`. `Ports` is a type parameter
  (`StorePorts`, `{store}`, by default), so an operation that needs a search port asks for it and
  no other operation does. `defineOperation(contract, run)`.
- `OperationRefusal(code, message?, details?)`: what `run`, or a port it calls, throws to refuse.
- Entry points: `@superbee/operations/contracts` carries contracts, schemas, envelopes and the two
  generators with no engine code, so a browser client can validate and advertise without Core's
  engine. `@superbee/operations` adds the operations and the run steps.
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

## How a door adds its own keys

The definition stays as it is; a door composes around it with plain zod. Spreading `.shape` is
safe because a contract's `input` carries no object-level checks.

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

At run time the door uses the same steps, with its own work between them:

```ts
const parsed = parseInput(documentsRead, raw, context, { schema: input });
if (!parsed.ok) return parsed.answer;
// ...the door admits the caller and scopes the store here...
try {
  const bare = await runParsed(documentsRead, { store }, { documentId: parsed.input.documentId }, context);
  return seal(documentsRead, { ...bare, readSnapshot }, { schema: answer });
} catch (error) {
  return refusalFor(documentsRead, error, context, { refuse: doorRefusal });
}
```

`seal` checks and measures the door's whole answer, so the bound holds for what the door sends.
`doorRefusal` maps the door's own failures (admission, resolution, its stores) to its own codes.
