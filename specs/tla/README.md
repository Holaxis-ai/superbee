# TLA+ specifications

These TLA+ models describe concurrency mechanisms whose correctness depends on how
separately committed steps interleave. The TLC model checker explores every interleaving within
small bounds. The models are checked against their own invariants; they are not generated from or
linked to the TypeScript source. Each spec's header maps its actions to the functions they model,
so a change to one of those functions should be mirrored in the spec.

| Area | Spec | Models |
| --- | --- | --- |
| `filesystem-lock/` | `FsLock.tla` | The cross-process mkdir lock (`packages/core/src/filesystem-lock.ts`) and the filesystem push role (`packages/core/src/filesystem-push-role.ts`) |
| `intent-journal/` | `WorkingCopy.tla` | Browser-local sync data flow: push, pull by heads, digest recording and deletion reconciliation (`packages/browser-local/src/local-bundle.ts`) |
| `intent-journal/` | `IntentLifecycle.tla` | The lifecycle of one document's intents: compose, claim, uncertain delivery, settle, reclaim, resume, resolve and retirement of acknowledged history |
| `intent-journal/` | `Preservation.tla` | Accepted local payload conservation through authoring, claim, crash, reclaim, acknowledgement, explicit disposition and retirement; see [implementation correspondence](EDIT-PRESERVATION.md) |
| `identified-write/` | `IdentifiedWrite.tla` | At-most-once delivery of an identified guarded write across lost answers, outcome expiry and store restarts (`packages/core/src/uncertain-write.ts`, `packages/server/src/router.ts`) |

## Status: fixes on `main` and design targets

The original models each have a `*.fixed.cfg` (filesystem-lock splits it in two to fit the CI budget) whose invariants and properties must all hold, and a set of
variant configs that must each produce one named counterexample. The fixed configs turn on knobs
that model fixes. Some of those fixes are on `main`; the others are design targets that `main`
does not implement:

- `FsLock.fixed.cfg` and `FsLock.fixed-stall.cfg` model the owner re-checks before quarantine and
  before a "stale" diagnosis (#310), and the abandoned-claim removal and `rmdir` rollback (#670),
  which are on `main`.
- `WorkingCopy.fixed.cfg` models pull consistency (#314) and one `sync()` at a time per runtime
  (#311), which are on `main`. It also turns on `AckInvalidates` (an acknowledgement drops the
  recorded heads digest), implemented by acknowledgement markers on `main` (#317).
- `IntentLifecycle.fixed.cfg` turns on `ReclaimBeforePush` and `AdmitRefused`, which are distinct.
  CLI hosted sync and both browser modes under the store's Web Lock reclaim before push.
  Exact mode with only an in-process lock cannot establish cross-tab ownership. Exact mode now folds a never-sent successor
  behind a content-refused head (#324), resolving that historical wedge through composition
  rather than implementing the model's `AdmitRefused` resolution rule.
- `IdentifiedWrite.fixed.cfg` models a proposed protocol (a client read-back rule plus a server
  stale-identity guard) that `main` does not implement. The documented at-most-once claims on
  `main` describe the current behavior instead (#312).

A fixed config therefore describes `main` only where every knob it turns on is a fix on `main`.
A variant config that turns off a fix on `main` reproduces the behavior before that fix, not the
current code. A config marked "open" below needs its stated caller and mode preconditions;
model counterexamples are not implementation reproductions. A passing bounded model check is not
a refinement proof of the TypeScript implementation.

## Running the models

The checker needs Java 11 or newer and `tla2tools.jar`. CI uses the TLA+ tools release and SHA-256
pinned in [`.github/workflows/tla-specs.yml`](../../.github/workflows/tla-specs.yml); download the
same release and check it before use:

```sh
curl -fsSL -o /tmp/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
echo "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88  /tmp/tla2tools.jar" | shasum -a 256 -c
```

Check every config, one area, or one config with the runner:

```sh
TLA2TOOLS=/tmp/tla2tools.jar specs/tla/run-tlc.sh
TLA2TOOLS=/tmp/tla2tools.jar specs/tla/run-tlc.sh specs/tla/intent-journal/*.cfg
TLA2TOOLS=/tmp/tla2tools.jar specs/tla/run-tlc.sh specs/tla/filesystem-lock/FsLock.fixed.cfg
```

The runner prints one line per config and exits non-zero when any config does not produce its
expected result: a fixed config that finds an error or does not finish, or a variant config that
finds no counterexample or a different one. On a mismatch it prints the end of TLC's output,
including the counterexample trace. Each area takes a few minutes on four cores; the fixed configs
dominate.

To see a counterexample trace or experiment with constants, run TLC directly from the spec's
directory. A config named `<Module>.<variant>.cfg` runs against `MC<Module>.tla` when that file
exists (it supplies model values), otherwise against `<Module>.tla`:

```sh
cd specs/tla/filesystem-lock
java -XX:+UseParallelGC -cp /tmp/tla2tools.jar tlc2.TLC -workers auto -deadlock \
  -config FsLock.bug-quarantine-aba.cfg FsLock.tla
```

`-deadlock` turns off deadlock checking, because every model has bounded budgets and reaches
terminal states by design.

### Config conventions

The first line of every config is `\* expect: pass` or `\* expect: <TLC error text>`, for example
`\* expect: Invariant M1 is violated`. The second line says what the config checks. A variant
config checks only the invariant or property it is expected to violate, so the reported
counterexample does not depend on the order in which TLC's workers find errors. Variant configs
use the smallest constants that still reproduce their counterexample.

When a fix lands, its knob should already be on in the fixed config; keep the variant config that
turns it off, since it shows the fixed config is strong enough to catch that defect. When a new
defect is found, add a variant config that reproduces it before changing the fixed config.

## filesystem-lock

`FsLock.tla` models one lock path, its token-derived `.stale-*` and `.released-*` siblings, and
contending one-shot processes that each claim, mutate and release. Callers are store locks
(`plain`), waiting push-role requests (`wait`) and `ifAvailable` push-role requests.

| Config | Checks | Expected |
| --- | --- | --- |
| `FsLock.fixed.cfg` | Mutual exclusion (`M1`), a holder's record stays at the lock path (`M2`), quarantine destinations hold only their dead owner's directory (`Fence`), rollback never meets a foreign record (`NoImpossible`), and honest "retry" and "stale" diagnoses; three contenders, plain and `ifAvailable` callers, crashes, removal of an owner-less lock left by a crashed claimer with `rmdir`, and failed owner writes rolled back with `rmdir` (#670) | pass |
| `FsLock.fixed-stall.cfg` | The same invariants with one live claimer suspended until its owner-less directory passes the abandoned-claim age, so another claimer removes it; three store-lock contenders, crashes, failed owner writes. Split from `FsLock.fixed.cfg` because the stall with `ifAvailable` callers does not finish within the CI budget | pass |
| `FsLock.bug-rename-rollback.cfg` | Before #670's review fix, rollback renamed its verified directory aside: another claimer removes it as abandoned, a third claims the path, and the rename moves that live lock away | `M1` violated |
| `FsLock.bug-quarantine-aba.cfg` | Before the quarantine re-check was added (#310), a lock released and reclaimed after the owner snapshot is moved aside while held | `M1` violated |
| `FsLock.bug-stale-diagnosis.cfg` | Before the diagnosis re-check was added (#310), a live replacement lock is reported as stale | `StaleDiagAccurate` violated |
| `FsLock.bug-pid-reuse-diagnosis.cfg` | Open: a crashed holder's reused pid keeps plain and waiting callers on a "retry" diagnosis | `RetryDiagAccurate` violated |
| `FsLock.bug-hostname-change-diagnosis.cfg` | Open: after a hostname change, a crashed holder's lock is diagnosed as "retry" forever | `RetryDiagAccurate` violated |
| `FsLock.assumption-pid-namespace.cfg` | Contenders that share the lock root from different PID namespaces break exclusion even with both re-checks | `M1` violated |

Assumptions the fixed config relies on:

- Every process that shares a lock root is in the same PID namespace and on the same host, so
  `kill(pid, 0)` answering "no such process" means the owner is dead. Containers that share `/tmp`
  and the hostname but not the PID namespace violate this; `FsLock.assumption-pid-namespace.cfg`
  shows the result.
- Nothing outside the lock protocol deletes a held lock directory (for example a temporary-file
  cleaner).
- The host uses the default POSIX policy, so directory contention errors never occur and every
  failed rename or removal is final.
- The filesystem reports directory birth times, and POSIX rename semantics hold (renaming onto a
  non-empty directory fails).
- Owner-record reads are definitive; the code polls transient read errors out and fails closed.
- A live claimer is suspended past the abandoned-claim age at most once per behavior. Each such
  removal lets every other claimer claim again without spending its wait budget, and this bound
  keeps the stall config checkable. The bound does not hide an `M1` or `M2` violation: abandoned
  removal and rollback remove only a directory with no owner record, a holder always has its
  record, and an opened owner record pins its directory, so no number of empty-directory removals
  can unseat a holder. One stall already reaches a claimer observing another claimer's directory.
- The real removal age comes from the directory's mtime; the model abstracts it as "the creator is
  dead or stalled". This over-approximates removals; the paths it drops end only in busy or
  malformed diagnoses, which are always accurate.
- `WriteFault` models only the owner-file create failing. A failure after a successful open leaves
  an empty record, which rmdir refuses, so it is equivalent to a crash at the write and affects
  liveness only.

Coverage limits of the two fixed configs:

- `FsLock.fixed-stall.cfg` uses plain callers only; a stall with `ifAvailable` callers did not
  finish within 9 million states.
- Neither fixed config includes `wait` callers.
- `FsLock.fixed.cfg` keeps main's constants and invariants and adds `WriteFault`. An aged
  directory with no owner record now goes through a removal attempt instead of straight to the
  wait check, which matches the code; only always-accurate diagnoses depended on the old branch.

## intent-journal

`WorkingCopy.tla` models two documents, one or two concurrent `sync()` runs over one store, a
third-party writer, and content-addressed versions, so an authority revert reproduces an earlier
heads digest. `TruthfulDigest` says a 304 answer never hides a difference between an unheld local
document and the authority; `NoRegress` says an unheld document never moves back to an older
authority state.

| Config | Checks | Expected |
| --- | --- | --- |
| `WorkingCopy.fixed.cfg` | `TruthfulDigest` and `NoRegress` with two runs serialized (#311) and pull consistency (#314), all on `main`, including `AckInvalidates` (#317) | pass |
| `WorkingCopy.bug-ack-keeps-digest.cfg` | Before acknowledgement markers invalidated older digests (#317), an acknowledgement kept the recorded heads digest; historical negative control | `TruthfulDigest` violated |
| `WorkingCopy.bug-pull-inconsistent-digest.cfg` | Before pull consistency was added (#314), pull records the listing's digest after a document changed between the heads answer and its fetch | `TruthfulDigest` violated |
| `WorkingCopy.bug-overlapping-sync.cfg` | Two unserialized runs: a pull whose listing predates a push acknowledgement deletes the acknowledged create | `NoRegress` violated |

`main` serializes `sync()` calls within one runtime (#311). Two tabs over one store are two
runtimes and are not serialized by it, so `WorkingCopy.bug-overlapping-sync.cfg` still describes
them.

`IntentLifecycle.tla` models one document's journal with crashes, lost requests and answers,
authority conflicts, content and authorization refusals, and an authority that records each
request identity's outcome. Its invariants say a request identity is resubmitted only after a
lookup found nothing, a possibly delivered identity is durably marked, an identity that may have
been applied is never superseded or resolved away, chained intents are submitted in order, and
retiring acknowledged history never removes the predecessor a live intent names. `Retire` models
only the keep-the-newest rule; the code's further preconditions (no older unsettled row, no kept
row naming a retired one) and its relaxed validation of the newest row are not modeled.
`EventuallyAllSettled` says every change is eventually acknowledged or resolved away.

| Config | Checks | Expected |
| --- | --- | --- |
| `IntentLifecycle.fixed.cfg` | All invariants (including `PredecessorPresent` under retirement as `retireAcknowledgedBody` does it) and `EventuallyAllSettled` with `ReclaimBeforePush` and `AdmitRefused` (`AdmitRefused` is a design target), every fault kind | pass |
| `IntentLifecycle.bug-never-reclaim.cfg` | Without reclaim after a crash an intent stays in flight. Exact mode needs the store lock for automatic recovery. Bare push callers own recovery. | `EventuallyAllSettled` violated |
| `IntentLifecycle.bug-refused-head-wedge.cfg` | Historical exact-mode wedge: a content-refused head with a never-sent chained successor; #324 now folds that pair, which this model does not represent | `EventuallyAllSettled` violated |
| `IntentLifecycle.bug-retire-newest.cfg` | Retirement allowed to remove the newest acknowledged row (`retireAcknowledgedBody` keeps it, `RetireKeepsNewest`) strands a live successor | `PredecessorPresent` violated |
| `IntentLifecycle.bug-claim-aba.cfg` | Open: `push` called outside the push role; the claim compares state only, so an intent claimed before can skip its lookup | `NoBlindResubmit` violated |

Abstractions: a pull or push step is one IndexedDB transaction or one await; the push role is a
mutex; the lookup rounds are collapsed to one lookup that may fail; retention expiry is left to
`identified-write`. See each spec's header for the full list.

## identified-write

`IdentifiedWrite.tla` models one identified write, a lossy network with deadlines and orphaned
requests, an outcome store with retention and restarts, and a third party that can restore earlier
bytes. `Mode` selects how the client treats "no outcome recorded": the reference wire resubmits,
the hosted transport trusts absence only within retention of the intent's creation, and the
proposed rule trusts absence only when the store provably saw the first send.

| Config | Checks | Expected |
| --- | --- | --- |
| `IdentifiedWrite.fixed.cfg` | `AtMostOnce`, `NoLostUpdate`, `NoMisleadingConflict`, `AckHonest` and `EventuallySettles` for the proposed client rule plus server guard (design target) | pass |
| `IdentifiedWrite.bug-ref-expiry.cfg` | Open: on the reference wire, a write whose answer was lost is applied again after its record expires and a third party reverted | `AtMostOnce` violated |
| `IdentifiedWrite.bug-ref-restart.cfg` | Open: the same through a memory outcome store restart, with no expiry | `AtMostOnce` violated |
| `IdentifiedWrite.bug-ref-misleading-conflict.cfg` | Open: a write that already landed is shown as a conflict | `NoMisleadingConflict` violated |
| `IdentifiedWrite.bug-hosted-wedge.cfg` | Open: the hosted transport reports UNKNOWN forever once absence falls outside retention of `createdAt` | `EventuallySettles` violated |
| `IdentifiedWrite.bug-no-server-guard.cfg` | The proposed client rule without the server guard: a restart with a duplicate request in flight applies it twice | `AtMostOnce` violated |

Abstractions: time is a few coarse ticks with retention of two ticks; the server's claim, apply
and record are one atomic step (faithful for the single-process memory store); there is one
document and one client; deletes are not modeled.

## accepted edit preservation

`Preservation.tla` checks a focused safety abstraction with two logical edits, two request IDs,
one crash and one worker. It separates accepted logical edits from delivery identities and counts
only durable local payloads as recovery copies until valid acknowledgement or intentional
supersession/recorded resolution. It assumes atomic persistence and valid correlated outcomes;
it does not prove those mechanisms or the TypeScript implementation. The
[correspondence and review contract](EDIT-PRESERVATION.md) maps transitions to source and tests,
including differences between exact and body mode and conservative retirement abstraction.

| Config | Checks | Expected |
| --- | --- | --- |
| `Preservation.correct.cfg` | `TypeOK` and `Preserved` under correct retirement | pass |
| `Preservation.witness.cfg` | A real outstanding older payload is reachable after acceptance, claim, crash, reclaim and chaining; `Preserved` still holds | `NoRecoveryWitness` violated |
| `Preservation.broken.cfg` | Artificial retirement of an older attempted, unacknowledged payload loses that edit | `Preserved` violated |

The witness and broken configurations are controls, not claims of current production defects.
