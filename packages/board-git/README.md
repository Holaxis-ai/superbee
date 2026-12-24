# `@superbee/board-git` — the board's git channel

The public-boundary ACCEPTANCE BAR for this package, written down before the package was extracted
from the CLI. The extraction is judged against this contract.

## What the package exports

Domain-neutral operations, typed results, and injected stores/adapters:

- **Porcelain ops** (`src/porcelain.ts`): the ONE spawn wrapper (`runGit`/`runGitBytes`, plus the
  throw-on-failure `mustGit`) and the named ops — provisioning/self-heal, stage-and-commit,
  fetch, push, `currentHead`, `countUncommitted`, `unpushedCount`.
  Channel constants (`BOARD_BRANCH`/`BOARD_REMOTE`/`BOARD_REF`/`BUNDLE_DIR`) are the
  `branch`-mode defaults of the BoardChannel seam (`src/channel.ts`).
- **The merge** (`src/merge.ts`): `mergeResolving` puts what the local board changed on the fetched one,
  path by path and with no checkout; it never follows a rename. Only where both sides changed one file
  does `git merge-tree` (Git 2.38 or newer) join the two texts. The shared version of every conflicted
  path stays, the local one is saved, and the result is one commit on the shared board. Then
  it moves the board folder. A rebase already in that folder is refused with its way out
  (`rebaseInProgress`), never finished or cancelled.
- **The move** (`src/move.ts`): `moveBoard`, the one way the board folder and its branch reach another
  commit, for the merge and for the pull that only fast-forwards (`fetchForPull`, then `fastForward`).
  Git checks the arriving files out into a private folder in the worktree's Git directory, and each takes
  its place by a rename. When a file was saved since the last commit nothing moves and the outcome is
  `edited`: the caller commits and asks again. A record in the Git directory names the branch and the
  two commits while files are being replaced; `settleStoppedMove` undoes a move that stopped, on that
  branch only, taking back only paths that are exactly as the move leaves them. The host calls it under
  the bundle root lock, before anything else that changes the folder. Nothing is committed or moved
  while a record waits.
- **Channel detection** (`src/channel.ts`, PR B): the `BoardChannel` union — `branch` (defaults
  `board`/`origin` from the porcelain constants), `in-tree`, `local-only` — and
  `detectBoardChannel`, a READ-ONLY classifier (injected remote probe for tests) that composes
  AFTER the provisioning state machine's heal/repair steps and never re-routes its reviewed
  guidance. Remote-unknown FAILS CLOSED: a dead probe is a typed indeterminate outcome, never
  "absent", never `in-tree`, never `local-only`.
- **In-tree read-side mechanics** (`src/intree.ts`, PR C): the supported semantics for a bundle
  committed with code on the current branch — the upstream DECISION TABLE (tracking config or an
  explicit no-comparison-basis outcome; never a guessed `origin/<branch>`), the mode-scoped
  cursor tier (`git-intree`), prefix-scoped awareness over the one `diffDocsBetween`, prefix-
  scoped unpushed/uncommitted/behind backstops, and `inTreeFetchAndRecord` — the fetch-and-report
  step session-start and `sync --pull-only` share. READ-SIDE ONLY: delivery is the user's own
  `git pull`; nothing here merges, rebases, pushes, or touches the working tree.
- **The diff family** (`src/diff.ts`): `diffDocsBetween` (the ONE ref-to-ref doc diff) and its
  two named projections, `changesSince` (the cursor feed) and `originDocsBetween` (the sync
  receipt's origin-side delta).
- **Error taxonomy** (`src/errors.ts`): `BoardGitError` + `classifyGitError` + the structural
  guard `isBoardGitError` (never bare `instanceof` — the dual-load hazard). The package's errors
  carry `code`/`details`/`help` ONLY; exit codes and envelopes are CLI boundary policy (the
  CLI `errors.ts`'s `cliErrorFromBoardGit`, the ONE mapping layer).
- **State store** (`src/cursor.ts`): `createSyncStore({stateDir, writeAtomic})` — the factory is
  the injection point; the CLI wires the default instance from its own credentials discipline
  (`~/.superbee-state/sync`, the CLI's private atomic writer). Plus the pure key/schema vocabulary
  (`bundleKey`, cursor/cache/marker types).
- **Neutral engine helpers** (`src/engine.ts`): `retargetBoardInterior`,
  `wedgedBoardRebase`, `resolveBundleKey`, `toDeltaRows`, `singleActor`,
  `provisionAnnouncement`.
- **Flow steps** (`src/flow.ts`, carved in A1 from the CLI's `commands/sync*.ts`): the named
  sync/establish engine steps — ref/tree probes, git-dir crash markers, the committed-folder
  case's plumbing-only commits, the converge `annotateLanded` probe. Git/channel orchestration
  only, per the bar below; the establish/sync state machines themselves (refusal policy,
  previews, receipts) remain CLI command flows.
- **The autopull mechanic** (`src/autopull.ts`): the staleness-window trigger and the shared
  pull-and-record step, with the store and the bundle-root discovery INJECTED (`AutoPullDeps`);
  the trigger's call sites and the wiring of those seams stay in the CLI.

## Focused board-state checks

Board-git owns the [store](src/cursor.ts) and [saved conflict copies](src/saved-copies.ts). The CLI
owns [store placement](../cli/src/cursor.ts), the [launcher override](../cli/src/runtime-context.ts),
and the [POSIX private-state adapter](../cli/src/posix-host.ts).

Run from the repository root with Git, Node.js 24.22.1 or a later Node 24 patch, and a writable
temporary directory on macOS or Linux. The fixtures use local Git repos.

```sh
npm ci
npm run build -w @superbee/core
node --test --import ./packages/board-git/test/ts-loader.mjs \
  ./packages/board-git/test/saved-copies.test.ts ./packages/board-git/test/host-policy.test.ts
npm run build -w @superbee/board-git
node packages/cli/scripts/run-test-command.mjs node --test \
  --import ./packages/cli/test/ts-loader.mjs ./packages/cli/test/cursor.test.ts
node packages/cli/scripts/run-test-command.mjs node --test \
  --import ./packages/cli/test/ts-loader.mjs \
  --test-name-pattern='runtime board state directory|deferred board attribution' \
  ./packages/cli/test/runtime-policy.test.ts
```

The loaders run workspace source. Rebuild Core after Core edits and `@superbee/board-git` after
board-git edits before rerunning the CLI checks. The filter avoids the unrelated MCP build.

To exercise real permission failures through the built CLI, run this from the root as a non-root
user on macOS or Linux. The fixture skips on Windows and under root.

```sh
npm run build
node packages/cli/scripts/run-test-command.mjs node --test \
  --import ./packages/cli/test/ts-loader.mjs \
  --test-name-pattern='two-clone founder e2e' ./packages/cli/test/sync.test.ts
```

Follow the [pre-commit checks](../../docs/maintainers.md#running-checks) for code changes. CI runs
board-git files in `runtime-common`, CLI files in `runtime`, and the first-party tarball's native
Windows board-sync check in `windows-installed`.

## What the package must NEVER export or import

- CLI invocations, help/usage text, rendering (TOON/JSON), environment resolution, exit
  behavior, or the CLI's `errors.ts`/`output.ts`/`invocation.ts`/`args.ts`.
- Command modules stay in the CLI as leaves consuming package APIs; the one legal reverse edge
  is the CLI's discovery layer consuming the package's `BUNDLE_DIR` constant.

## Completion criteria (from the plan's acceptance bar)

The extraction is complete only when: the package imports no CLI source and the
import-direction test (`test/import-direction.test.ts`, shipped with A1) has NO allowlist in any
merged commit; branch-mode behavior and output are pinned by parity tests; unknown remote state
cannot select or establish in-tree mode; in-tree v1 cannot push, create a board branch, or run
autopull; and the npm artifact still installs as one CLI.
