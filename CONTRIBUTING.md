# Contributing to Superbee

This is the repository-local authority for contribution workflow. Product intent and work records
live in the selected project bundle; executable behavior lives in source, package scripts, and CI.
When those surfaces disagree, stop and repair the disagreement instead of choosing the convenient
answer.

## Start here

1. Fork or branch from the current `origin/main`. For code work, run `npm ci` from the repository
   root before trusting dependency-backed checks in a fresh worktree. Documentation-only checks
   need only their actual dependencies: Node built-ins require no install; identify any reused tools
   and their applicable source provenance before trusting them.
2. Read `CLAUDE.md` for the mandatory cold-start and safety rules. Use this document for the
   contribution procedure.
3. Keep the change to one coherent behavioral or policy claim. If correctness needs another
   decision, make it explicit and order it first.
4. Build from the repository root. Use the root `./superbee` shim when exercising the freshly built
   CLI.
5. Develop with Node.js 24.22.1 by default on macOS or Linux. Published packages run on supported
   Node.js 22, 24, or 26 releases, with 22.14.0 as the minimum. The first-party executable
   supports native Windows local projects, existing Git boards and Hosted checkouts. Use macOS,
   Linux or WSL2 for the build and full CLI contributor workflow.

A fresh clone does not need an installed Agent Skill or a project bundle to build, test, or submit
code. It does need the maintainer-supplied bundle or an exact scoped handoff to claim project
work, change product intent, or write durable Task and Review records. Do not initialize a
replacement bundle or guess missing project state. Ask the maintainer for the selected bundle or a
bounded packet, and continue only with work that does not depend on that state.

## Roles and verbs

Ownership follows the verb, not the runtime or the task packet.

| Role | Owns | Does not own |
| --- | --- | --- |
| Builder | Implement one claim, run its pre-commit evidence, commit the coherent unit | Push, open PRs, sync the project bundle, dispatch CI, publish, release, or merge |
| Orchestrator or solo agent | Verify commit identity and scope, integrate commits, push once and open an in-scope PR for authorized implementation, dispatch CI for the integrated SHA, and take an eligible PR through the protected merge queue | Re-run valid builder evidence as ceremony, rewrite a builder's commit, or bypass required reviews, QA, checks, or the merge queue |
| Reviewer / QA | Inspect the exact target, attack the named risk, and record the result | Move the target while reviewing it or substitute broad reruns for a focused probe |
| CI | Decide whether the pushed SHA passes the full repository gate | Author policy or repair a failing change |
| Human maintainer | Set or narrow implementation scope, place a hold on delivery, and authorize other external or destructive operations | Delegate release, publication, deployment, or other authority by implication |

A sub-agent commit is the handoff. The orchestrator checks its parent, diff, message, and evidence;
it does not amend the commit. A void result - missing exit code, a changed tree after the run, or a
test that did not exercise the claimed bytes - is rerun at the same pre-commit scope. Integration of
several green commits is new evidence and belongs to CI on the integrated SHA.

## Engineering principles

- Treat `canonical`, `parity`, and `gate` as executable claims. Back each with one owning primitive
  or a direct agreement check.
- When a contract has multiple public surfaces, use one per-row agreement table. Collapse behavior
  into one primitive where possible; test only projections that must remain separate.
- Put deterministic adversarial tests beside risky boundary changes, especially security,
  concurrency, destructive writes, migrations, remote selection, and replay or recovery.
- A consolidation removes the superseded implementation, tests, and commentary in the same unit.
- Keep source comments to stable, non-obvious reasons. Review history belongs in the PR or project
  bundle.

## Branches, commits, and integration

Start from current `origin/main`, not another PR tip. Commit one reviewed unit with a descriptive
message and no AI-attribution or tool-generated authorship trailers. Do not force-push an open PR
except for an explicitly coordinated rebase; preserve review deltas as appended commits.
Implementation approval authorizes the orchestrator or solo agent to push the feature branch,
open an in-scope PR, and take it through the protected merge queue without separate permission.
Opening the PR after the branch push starts PR CI. Enqueue the PR after applicable independent
review, QA, and required PR checks pass. Monitor the queue through merge and verify the outcome.
Respect any human hold or explicitly narrower authorization. Release, publication, deployment,
and other external actions require their own authorization.

After merging another branch into a working branch, re-read generated prose near the change and the
front-door README. A generator can prove byte agreement; it cannot prove that retained prose is
still true.

### Dispatch and agent work

Dispatch one independent claim per packet. Name no broad gate by default: builders run the
pre-commit smoke and touched target, while CI gates the integrated SHA. Preserve the empirical probe
that the risk requires, even when it is slow. Do not dispatch an agent for a read that a bounded
search answers.

Every packet that depends on project state names the selected bundle, an actor, exact authorities,
the phase-boundary Context Note requirement, and prohibited external verbs. A packet cannot grant a
builder authority to push, open PRs, sync, dispatch CI, publish, release, or merge.

## Checks and CI

CI on the pushed SHA is the authoritative gate. During implementation, run the smallest lane that
owns the affected behavior. `npm run check` is the fullest local stand-in only when CI is
unavailable; the pre-commit smoke is not the full gate.

For code changes, builder smoke is root build and typecheck plus the owning targeted tests named in
the task packet. Select the affected test files or supported test filters; a package script that
runs every test is not automatically the required smoke. Cover the changed public behavior and
preserve any load-bearing adversarial probe. Documentation-only changes use their relevant document
checks. Reviewer and QA packets reuse valid exact-SHA evidence and add focused probes, not broad
suite reruns.

Expand local coverage only for a named risk or coverage gap, or when CI is unavailable. Record the
reason in the packet before starting; routine caution alone is not a reason to duplicate CI's full
suites. Before long runs, verify the packet's supported Node runtime, complete required dependencies,
and necessary fixture permissions. Keep source and generated artifacts frozen while tests execute,
and report each command's own exit.

The runtime lane builds each TypeScript project before running `typecheck:after-build`. That
command retains checks for bundled/Vite packages and any additional or newly introduced check;
only an identical `tsc --noEmit` check is satisfied by the preceding compilation. Standalone
`npm run typecheck` remains available without relying on a preceding root build.

Two validations exist, and each needs exactly one run. PR validation (`pull_request`) proves the
proposed change against its base before merge. Release-source validation is the newest recorded
`CI required lanes` verdict on the exact tagged commit — ordinarily the `push` run on the merged
`main` commit; `release.yml` consumes that verdict fail-closed instead of rerunning CI. The
maintainer, orchestrator, or solo agent opens the PR immediately after the branch push so its run
starts pre-merge validation. Dispatch `CI tests` on a branch only when no PR will exist promptly,
since a PR run and a branch dispatch on the same SHA duplicate coverage. One run can satisfy both
validations only when the merged SHA equals the validated SHA. Merge-group CI evaluates GitHub's
candidate integration SHA; do not substitute its verdict for a different final merge/tag SHA. CI and CodeQL
support `merge_group: checks_requested`, with the same full lanes and required status names as PR
runs. A first-attempt main push may reuse a complete successful queue proof only on the identical
source SHA through `scripts/ci-queue-proof.mjs`; unknown or unavailable proof runs full CI. The
engines-floor smoke always executes. Manual dispatch and push rerun attempts always execute full
CI. Every proof checkout binds `github.sha` explicitly. Queue runs do not cancel each
other through PR cancellation rules.
`scripts/ci-lanes.json` records queue capability only. Live activation is verified by the read-only
`infrastructure/github-ci` preflight and recorded in the project bundle. The private
[holaxis-infrastructure runbook](https://github.com/Holaxis-ai/holaxis-infrastructure/tree/main/github/superbee)
owns the settings rollout after these workflows and current-main status evidence exist.

The canonical and both legacy engine gates call the same queue-aware wrapper from the candidate
checkout. It uses the strict `.github/actions/ci-gate` evaluator for ordinary full results; reuse
requires complete native queue-run/job/check association, unchanged newest-run and attempt identity,
successful current engines-floor smoke, and no newer pending or unsuccessful manual/main-push
run on that source. The current push cannot veto itself. A stale aggregate refuses with full-dispatch
recovery.
The complete explicit policy must agree with every required lane. Consumer repositories pin the
shared action to a reviewed full SHA and retain their own lane/scope wiring tests. The scripts lane
runs the queue-proof fixtures, shared evaluator suite and engine readiness tests. Terraform validation and
mocked-provider tests run in the private infrastructure repository.

The finite product-validation lane projection below is checked against `scripts/ci-lanes.json`, root
package scripts, and `.github/workflows/ci-tests.yml`. Change the executable topology first, then
update this table in the same unit. Hosted security analysis is projected separately below because
it uploads findings to GitHub code scanning and has a schedule independent of the product gate.

<!-- contributing-ci-lanes:start -->
| Lane | Local command | CI job | Node |
| --- | --- | --- | --- |
| runtime | `npm run ci:runtime-cli` | `runtime` | 22, 26 (4 shards each) |
| runtime-common | `npm run ci:runtime-common` | `runtime-common` | 22, 26 |
| aliasing-host | `npm run ci:aliasing-host` | `aliasing-host` | 24.22.1 |
| distribution | `npm run ci:distribution` | `distribution` | 24.22.1 |
| browser | `npm run ci:browser` | `browser` | 24.22.1 |
| scripts | `npm run ci:scripts` | `scripts` | 24.22.1 |
| smoke-node-22 | workflow only | `smoke-node-22` | 22.14.0 |
| windows-installed | workflow only | `windows-installed` | 22.17.0 |
<!-- contributing-ci-lanes:end -->

The `runtime` job runs four CLI shards per Node version. Each shard builds, then assigns the
caller's discovered test files by descending estimated duration to the least-loaded shard, with
stable filename/index tie breaks. `packages/cli/scripts/test-durations.json` records timing
provenance and a positive fallback for new files; weights affect scheduling only. Refresh estimates
from exact-SHA CI timings after large suite changes. Each crash scenario has its own test file and
process. Reproduce a CLI shard with `SUPERBEE_TEST_SHARD=1/4 npm run ci:runtime-cli`.

The independent required `runtime-common` job builds, runs remaining post-build typechecks, and
discovers every non-CLI workspace test script once per Node version. It excludes the CLI by package
identity and fails if workspace patterns change without an updated discovery rule. Without a shard
variable, `npm run ci:runtime` remains the complete local runtime command, including every workspace.
An explicitly empty `SUPERBEE_TEST_SHARD` is invalid; unset it to run the complete suite.

CodeQL runs in `.github/workflows/codeql.yml` on pull requests to `main`, pushes to `main`, merge-group
candidates, a weekly schedule, and manual dispatch. Its JavaScript/TypeScript configuration is
`.github/codeql/codeql-config.yml`; both surfaces are pinned by `scripts/ci-lanes.json` and
`scripts/workflow-codeql-topology.test.mjs`. Every action in the CodeQL workflow is pinned to a
full commit SHA because the analysis jobs upload security results and also run unattended.

<!-- contributing-codeql-analysis:start -->
| Analysis | Source scope | Build mode | Query coverage | Threat model |
| --- | --- | --- | --- | --- |
| JavaScript/TypeScript | `packages`, `scripts`, `.github/actions/ci-gate`, `infrastructure/github-ci`; excludes dependencies, `dist`, tests, e2e, fixtures | `none` | default + `security-extended` | remote + local (beta) |
| GitHub Actions | `.github/workflows` | `none` | default + `security-extended` | CodeQL Actions defaults |
<!-- contributing-codeql-analysis:end -->

`CodeQL required analyses` fails unless both analyses complete successfully. That status proves
extraction, query execution, and result upload; it does not mean the result contains no alerts.
Finding-based merge enforcement belongs to GitHub's separate `Require code scanning results`
ruleset. After the first hosted pull-request and `main` analyses succeed, a human may bind the
aggregate as an app-sourced required status check and create a default-branch code-scanning ruleset
in `Evaluate` mode, select CodeQL plus explicit alert thresholds, observe its effect, and only then
make it Active. Until that hosted settings receipt exists, describe CodeQL as advisory scanning,
not a merge gate.

Threat models are a beta CodeQL capability. The `local` model is load-bearing for command-line
arguments, environment values, stdin, filenames, and file content, so inspect CodeQL's hosted tool
status after initial setup and after relevant CodeQL changes. The built-in queries cover command,
shell, second-order Git/Hg, and path-injection classes; product tests and review still own generic
non-shell option injection, containment, symbolic-link, permission, atomicity, and destructive-scope
invariants.

The `TLA+ specs` workflow in `.github/workflows/tla-specs.yml` model-checks the specifications under
`specs/tla` with a pinned, checksum-verified TLC release on pull requests, pushes to `main`, and
manual dispatch. It is not a required lane and is outside the lane projection above.
[`specs/tla/README.md`](specs/tla/README.md) owns how to run the models, what each config checks,
and which fixed configs model changes that have not merged.
Changes affecting accepted local edits, journal recovery, acknowledgement, explicit disposition,
or history retirement must follow the [preservation correspondence review](specs/tla/EDIT-PRESERVATION.md#change-review):
identify the affected model transition and regression rows, and explain any remaining correspondence
gap. Passing a bounded model does not establish that the implementation refines it.

The `OKF upstream watch` workflow in `.github/workflows/okf-upstream-watch.yml` reports drift in
the OKF specification; it is not a PR gate and never commits. Weekly, it compares the latest
`SPEC.md` commit in the canonical OKF repository with the reviewed pin and reads every upstream
sample bundle with the built CLI's `status --json`; a nonzero exit, a malformed document, an
invalid timestamp, a symbolic link, or an empty bundle is a conformance failure. A check job with
no write permission and no npm cache hands a JSON result to a report job that holds
`issues: write`, reads no upstream content, and re-validates the result before writing anything.
Drift opens at most one `upstream-drift` issue per drift, identified by a hidden body marker; an
open or closed issue with that marker suppresses a repeat. Network or API failures open a separate
`Upstream watch failing` issue instead. Manual dispatch defaults to a dry run. The reviewed pin
lives in `scripts/okf-upstream-watch.json`. To resolve an issue, review the linked upstream change,
adapt Superbee if needed, and bump the pin in the same PR. Locally,
`node scripts/okf-upstream-watch.mjs --dry-run` (after `npm run build`) prints the report without
filing anything.

### GitHub Action pin renewal

Every remote action reference uses a full lowercase commit SHA plus its exact `vX.Y.Z` release
in a same-line comment. Workflow files own the version and SHA inventory.
`scripts/ci-lanes.json` owns the reviewed allowlist of exact `owner/repo[/subpath]` identities.
New identities require an explicit policy edit and review. Referenced local actions must be
repository-contained composites; their nested action references follow the same policy. Reusable
workflows and local JavaScript or Docker actions require a separately reviewed policy extension.

Dependabot checks root workflows weekly and groups `github/codeql-action*` updates into one PR.
CodeQL `init` and `analyze` exchange versioned configuration, so all CodeQL steps must use the same
commit SHA and release label. The CodeQL topology test checks this agreement without fixing a
particular release.

A renewal of an approved identity can pass with only its
workflow SHA and version-comment edits, including removal of the last use of an old major.
`npm run ci:scripts` runs offline syntax, identity, source-agreement, and topology tests.
The required hosted scripts job separately runs `npm run verify:action-upstreams` on every CI
trigger, with only the existing read-only GitHub token passed to that step. It checks every observed
pin against the exact upstream release tag, resolves annotated tags to a commit, and checks action
metadata at that immutable commit and approved subpath. Missing, mismatched, or unverifiable evidence
fails the job; bounded retries handle transient API failures. Locally, run the verifier with a
read-only `GITHUB_TOKEN` when API limits require authentication.

Commit and annotated-tag signature metadata is reported as diagnostic evidence. Upstream tag
correspondence does not establish code safety, enforce signatures, inspect transitive upstream
dependencies, or isolate Actions before other workflow jobs execute them. Human PR review and the
existing merge queue remain required; major renewals also need compatibility review. Refresh
Dependabot branches after this policy lands so their checks evaluate the current validators.

CI coverage and broader local reproduction commands by reach (not the default builder smoke):

| Touched surface | Owning CI coverage / local reproduction |
| --- | --- |
| Package source or tests | `npm run ci:runtime` |
| `package.json`, `scripts/`, or packaging code | `npm run ci:distribution` and `npm run ci:scripts` |
| `packages/ui`, `packages/browser-local`, or embedded browser code | `npm run ci:browser` |
| Workflow topology or `scripts/ci-lanes.json` | `npm run ci:scripts`; for CodeQL-only iteration, start with `node --test scripts/workflow-codeql-topology.test.mjs` |
| Host-class-dependent tests (case or normalization fixtures, the identity lock) | `npm run ci:aliasing-host` |
| `.github/workflows/release*.yml` | `npm run ci:scripts` (workflow invariant test), then one rehearsal against a disposable package before first live use |
| `specs/tla` or `.github/workflows/tla-specs.yml` | `specs/tla/run-tlc.sh` on the touched area's configs |
| `scripts/okf-upstream-watch.*` or `.github/workflows/okf-upstream-watch.yml` | `npm run ci:scripts`; a live `node scripts/okf-upstream-watch.mjs --dry-run` |

A CI topology change must update `scripts/ci-lanes.json` and this table in the same unit; never
add path skipping without a separately reviewed fail-closed classifier. Automatic CI runs on Linux
plus the `aliasing-host` lane, which runs `npm run ci:aliasing-host` on macOS with
`SUPERBEE_TEST_EXPECT_ALIASING_HOST=1` (the Linux runtime jobs set `0`) so tests whose native
branch needs a case-aliasing filesystem execute and fail closed on a mismatched host. The lane's
scope is a constraint, not a list: `scripts/aliasing-host-coverage.test.mjs` fails when a
host-sensitive workspace test is not executed by the lane's script chain. The `windows-installed`
lane installs the candidate `superbee` and reusable CLI tarballs. It checks local project setup,
Git board sync, workspace access, and Hosted sign-in, checkout and sync on a native Windows runner.
It uses Node 22.17.0, the first Node 22 release with the libuv fix for Windows file identity.
The Linux installed-package smoke continues to use the package engines floor.

### Running checks

Before each code commit, run root `npm run build` and `npm run typecheck` plus the owning targeted
tests. Documentation-only and test-only policy corrections with no consequential mechanism change
use their relevant targeted checks under the Assurance tier below. Full repository or package
suites are not the default local smoke; broader coverage follows the named-risk rule above. For
exact CI lanes and reproduction components, use the table above and `scripts/ci-lanes.json`.

For changes to Git board state, see the [focused board-state checks](packages/board-git/README.md#focused-board-state-checks).

Redirect potentially large output to a temporary log and read the command's own exit code. A pipe
to `tail` or `grep` reports the last process's status and can turn a failing check into a false
green. On success, inspect nothing further; on failure, inspect matching failures and a bounded
tail. Report the command, exact tested commit or tree state, and observed exit code.

`examples/sample-bundle` is the externally shaped interop fixture. Its unquoted timestamps,
relative links, and wrapped lists must round-trip without being reformatted into a Superbee-only
shape.

## Build and package

Run `npm run check:package-versions` before installing or building after a runtime-library
version edit. This dependency-free source check validates the synchronized core/server pair,
their exact dependency, and the workspace lock metadata and links of core, server,
markdown-renderer, cli, view-host and operations. It also checks browser-local's and
view-host's exact source Core dependency and its lock
projection: the CLI and browser-local exchange typed Core errors and must resolve one source
cohort, and a View host page uses one Core. This source check does not alter independently
published browser-local or view-host versions.
It also checks their existing publish access and registry policy without publishing anything.
The cli, view-host and operations versions are independent of the core/server version.
Manifests own versions and dependency declarations; the lockfile is their checked projection.
The renderer's core peer policy permits `||` alternatives of exact versions and stable
`^major.minor.patch` ranges; prereleases require an exact alternative. Other range syntax or
build metadata fails closed and needs a reviewed policy extension, not a guessed interpretation.
The existing CI install jobs run this check before `npm ci`; no new build lane is introduced.
Its timing covers JSON validation only, not registry availability or artifact compatibility.
Existing packed consumer proofs and release controls remain required and separate.

Before staging or handing off a CLI/Core candidate intended for the GitHub plugin, the release
owner runs the offline impact check against the **final** source and supported plugin checkout:

```sh
npm run --silent check:consumer-impact -- --candidate /path/to/superbee --candidate-sha FULL_FINAL_SHA --plugin /path/to/superbee-plugins --plugin-sha FULL_REVIEWED_PLUGIN_SHA
```

Repeat with `--cli-tarball /path/to/retained-cli.tgz` and, when available,
`--core-tarball /path/to/retained-core.tgz` after the existing native build. This reads the literal
archives without executing them, binds their SHA-256 and the CLI's baked source/Core ABI to the
final candidate, and checks the plugin descriptor, exact peer/development pins, lock projection,
CI install target and contract assertion. Exit 0 means those declared expectations agree; exit 1
reports required companion changes; exit 2 refuses incomplete or changed evidence. Re-run after
any queue composition, source SHA, plugin checkout or archive change, even if the CLI version is
unchanged. Keep the result with the existing Task/Release handoff; it is evidence, never release
authority or a substitute for the existing archive tests, attestations or finalizer.

The JSON proposal includes only exact replacement files with old-byte SHA-256 preconditions.
It does not edit a checkout or create a PR. Apply it only to the named plugin SHA after checking
those preconditions; review current README/install guidance separately while preserving historical
checkout pins. A lock containing installed Core registry bytes refuses a proposal until a normal
registry-verified lock update is prepared. Proposed metadata is unverified: after the existing
finalizers verify publication, test the proposed checkout against the exact published Core and
final CLI archive, then use ordinary review/CI for the companion PR. This first slice deliberately
leaves cross-repository PR deduplication and registry-backed consumer automation with the existing
`verified-package-consumer-update-prs` task. Do not widen Core pins: the exact helper version is
the current plugin ABI. Plugins continue to use reviewed Git checkout/build/folder registration.

For the Core-to-GitHub-plugin release handoff, use the owning command after the native CLI archive
has been retained and attested. It always invokes the exact-candidate check above, then verifies
the named successful Core/Server finalizer, both published versions, actual Core registry integrity,
native CLI/Core tag attestations and candidate Core source-tree equality with its library tag:

```sh
npm run --silent release:github-handoff -- --candidate /path/to/superbee --candidate-sha FULL_FINAL_SHA --plugin /path/to/superbee-plugins --plugin-sha FULL_BASE_SHA --cli-tarball /path/to/retained-cli.tgz --cli-sha256 EXACT_CLI_SHA256 --core-tarball /path/to/retained-core.tgz --core-sha256 EXACT_CORE_SHA256 --core-finalizer-run SUCCESSFUL_NATIVE_RUN_ID
```

This explicit operator command uses anonymous npm reads and the existing authenticated `gh`
session; it adds no stored credential, Actions permission or automatic cross-repository authority.
It is a read-only plan by default. To create a new draft, review the output and repeat the same
complete verified invocation with `--create-draft`; restored JSON is never accepted as authority.
Draft creation is disabled in GitHub Actions. No release/staging workflow invokes this command
automatically. The earlier source check remains the pre-staging step; this archive-bound command
owns the subsequent handoff. Keep its result with the existing Task/Release evidence.

The target is fixed to `Holaxis-ai/superbee-plugins`, default `main` and the exact supplied base.
The command reuses a matching open owner proposal without editing its body, source or draft state,
and returns the fresh source/archive evidence for that owner. It refuses conflicting owners/files,
changed bases, incomplete publication and unverifiable evidence. New drafts contain only the exact
proposed files, with a deterministic native branch/key; partial branch recovery verifies the whole
tree, parent and message and never overwrites a branch. Closed proposals remain closed. Changed or
uncertain native outcomes return a hold with the known branch/PR target (exit 3); inspect native
state before retrying. A lost create response triggers read-back before any later proposal.

The draft is not a release approval or installed-compatibility verdict. Its owner still reviews
README/install guidance, runs the proposed checkout against the exact archives, checks current
base/head/evidence, waits for CLI npm publication/finalization and follows ordinary review/CI/merge.
This command never merges downstream, changes an existing owner's proposal, publishes a plugin,
widens a version range or registers global plugin state. Broader consumer automation stays deferred.

The private build-only `packages/package-verification` workspace owns shared isolated subprocess,
cleanup, exact byte/identity comparison, and bounded metadata-access primitives. The installed CLI
proof consumes it directly; it is absent from product runtime dependencies and tarballs. Docs and
Portal import generated snapshots before dependency installation. The workspace README owns the
explicit refresh and separate offline integrity/source-provenance checks. Product journeys,
release selection, provider range policy, approvals, and retained receipts remain consumer-owned.

For in-process recipe parsing and record checks, see the
[core recipe validation API](packages/core/RECIPES.md).

`npm run build` produces sibling package outputs and bundles the CLI at
`packages/superbee/dist/superbee.mjs`; a package-scoped build can leave imported sibling outputs stale.
Use `./superbee` for in-repository CLI journeys. At minimum, exercise `init`, `doc write` and
`doc read`, `list`, `link add` and `link show`, and `status` against a scratch bundle when CLI
behavior changes.

`npm run verify:npm-package` proves the installed tarball, its allowlist, command identity,
zero-runtime-dependency boundary, and offline create/query journey. `npm run check:skill -w
superbee` proves that the generated npm Agent Skill bytes match their source. Release publication
has a separate action-time contract; passing either check does not authorize publishing.

`npm run verify:runtime-libraries` consumes the fixed `out/superbee-core.tgz` and
`out/superbee-server.tgz` pair and proves synchronized public metadata, the exact
server-to-core dependency, and a Worker-safe external consumer. It never builds or repacks the
supplied artifacts. The dedicated
`libraries/v<version>` workflow is the only automated release path for that pair.
Its finalizer reads npm anonymously, proving the pair is publicly downloadable; no library
release job receives a long-lived npm credential.

`npm run verify:cli-library` consumes the retained `out/superbee-cli.tgz` and the workspace build
that produced it. It reads the runtime metafile, workspace manifests and source inventory, UI build
outputs, and CLI runtime output; in-memory esbuild probes derive MCP asset evidence. It never
rebuilds or repacks the CLI. All archive consumers use a private exact-byte copy, and the proof
checks that the retained original still equals those bytes before returning.
The shared installed-consumer proof covers the facade, declarations, inert imports, resources,
executable identity and offline create/write/read behavior. It reads the packed runtime and v2
embedded record and requires clean source equal to HEAD and `GITHUB_SHA`. It compares each committed
Core/Server package to its named `libraries/v<version>` tag, excluding only the top-level
`test/*.test.ts` entries selected by each library's test runner. Test fixtures, support files,
manifests, build configuration and packed documentation remain in the comparison. The runtime
and embedded UI module inventories reject imports from the exempt test paths. Missing tags or
changes to other library paths require a library release first.

The independent `cli/v<version>` path in `release-cli-library.yml` builds the root once, packs once,
and retains those bytes through digest checks, attestation and OIDC publication with npm
provenance. Only the build job checks out or executes repository code. First version `0.1.0-pre.1`
needs human bootstrap on `next`; later versions publish on `next` for prereleases or `latest` for
stable versions, and the workflow then dispatches the read-only `release-cli-library-finalize.yml`,
which verifies anonymous registry metadata and tarball bytes against the signer workflow, exact
CLI tag and packed source commit; it does not create a GitHub Release. `prepublishOnly` is an
ergonomics tripwire.

Before first live use, rehearse with a disposable package and have a maintainer configure and verify
an immutable `cli/v*` tag ruleset, the release environment's `cli/v*` allow-list, and the package's
OIDC trusted publisher for `release-cli-library.yml`. Verify npm requires 2FA and disallows tokens,
and complete the new-package bootstrap. Existing `v*` and `libraries/v*` controls do not cover this
namespace automatically. Local tests cannot establish these provider settings or authorize release.

`@superbee/operations` has its own version and its own small workflow, `release-operations.yml`,
so it can release as often as operations move into it without touching the Core/Server pair. Its
Core peer range says which Core it works with. The workflow builds Core and operations, runs the
operations tests, packs once, and publishes those bytes through OIDC trusted publishing with
provenance: prereleases on `next`, stable versions on `latest`. It has no attestation job, no
finalizer and no staged fallback.

The first release, `0.1.0-pre.1`, is a one-time setup, in this order:

1. A maintainer adds `refs/tags/operations/v*` to the creation-only tag ruleset (admins create)
   and to the "release tags are immutable" ruleset, and allows tag `operations/v*` in the
   `release` environment's deployment tags.
2. Push the tag `operations/v0.1.0-pre.1` on the merged `main` commit. npm does not serve the
   package yet and trusted publishing cannot create one, so the run publishes nothing; its summary
   prints the retained tarball's digest, the human publish command and the trusted publisher
   values.
3. The maintainer publishes that tarball with 2FA. npm also puts a new package's first version on
   `latest`, not only `next`; that is expected once.
4. On npmjs.com the maintainer adds the trusted publisher (`Holaxis-ai/superbee`,
   `release-operations.yml`, environment `release`, `npm publish` allowed) and sets publishing
   access to require 2FA and disallow tokens.

Every later release: bump `version` in `packages/operations/package.json` and the
`packages/operations` entry in `package-lock.json`, run `npm run check:package-versions`, merge
to `main`, then push the tag `operations/v<version>` on that `main` commit. A not-found answer
from npm for any version after the first fails the run instead of skipping the publish. Once the
settings in step 1 are in place, only admins create `operations/v*` tags, nobody moves or deletes
them, and only those tags reach the `release` environment.

`@superbee/view-host` releases the same way from `view-host/v<version>` and
`release-view-host.yml`, which also runs the package's external packed consumer proof. npm
already serves the package, so there is no bootstrap: a not-found answer fails the run.
Prereleases publish directly on `next`; stable versions stage on `latest` for human npm
approval, as Core and Server do. Before the first tag a maintainer adds `refs/tags/view-host/v*`
to both tag rulesets, allows tag `view-host/v*` in the `release` environment, and adds the
package's trusted publisher (`Holaxis-ai/superbee`, `release-view-host.yml`, environment
`release`, `npm publish` allowed). The package was first published by hand, so the maintainer also checks
that its publishing access requires 2FA and disallows tokens, and sets it if not.

The three release workflows (`release.yml`, `release-cli-library.yml`, `release-libraries.yml`)
use npm trusted publishing. The gate is the reviewed merge to `main`, two separate tag
rulesets on `v*`, `libraries/v*` and `cli/v*`, and the `release` environment's tag-pattern policy.
A creation-only ruleset with a repository-admin bypass means only admins create release tags. The
existing "release tags are immutable" ruleset blocks update and deletion for everyone with no
bypass; never add a bypass to it, since the finalizers rely on immutable tags. Pushing such a tag
publishes to npm. Agents push a release tag only when explicitly asked by a human with
release authority. Each package's npm trusted publisher must name `Holaxis-ai/superbee`, its
release workflow file and environment `release`, with `npm publish` allowed; npm entries cannot be
edited, so a maintainer deletes and recreates an entry to allow it. Core and Server prereleases
publish directly to `next` and fail on publish errors. Stable Core and Server versions stage for Mike
to approve Core first, then Server, before manually dispatching the finalizer. The executable and
CLI library workflows can still fall back to staging on publish errors. Each staged run summary
prints the approval and finalizer commands. The finalizers allow about ten minutes of backoff for
npm to serve the requested version, channel, and tarball bytes. An auto-dispatched finalizer waits in its family's
shared concurrency group; if another tag of the
same family is pushed meanwhile, GitHub may cancel that pending run, so re-dispatch it by hand.

## OKF compatibility

The CLI defaults new bundles to OKF v0.3. Choose v0.2 or v0.1 explicitly for older clients.
Existing bundles keep their declared edition, with a v0.1 fallback for older bundles without a
declaration. Core's programmatic `initBundle` keeps its v0.2 default for callers of the older
document write API.

<!-- contributing-okf-matrix:start -->
| Edition | New CLI bundle | Existing writes | Meaningful-change clock | Offline authority |
| --- | --- | --- | --- | --- |
| 0.1 | `--okf-version 0.1` | retain 0.1 | top-level `timestamp` | this section plus core edition tests |
| 0.2 | `--okf-version 0.2` | retain 0.2 | `generated.at` when present, with legacy `timestamp` fallback for reads | this section plus core edition tests |
| 0.3 | default | retain 0.3 | `generated.at` for meaningful edits, preserved for formatting and verification | local Core mutation and CLI tests |
<!-- contributing-okf-matrix:end -->

Across supported editions:

- `index.md` and `log.md` are reserved; only a directory's `index.md` may carry reserved-file
  frontmatter. Concept documents require a non-empty `type`, and unknown frontmatter keys survive
  round trips.
- Superbee's own records keep their current locations; any new kind of Superbee-owned data lives
  under the reserved root `_superbee/`. Core's `OWNED_LOCATIONS` is the one list; see
  [Bundle sections](packages/core/README.md#bundle-sections).
- Writes normalize only the selected edition's document shape. v0.1 retains or creates its legacy
  `timestamp`; raw v0.2 transport does not invent optional `generated`, legacy clocks, or legacy
  actor fields. Engine-mediated v0.2 creates seed one standard `generated` clock when the document
  carries no usable time (definition installs opt out to stay source-comparable). Substantive
  product mutations advance the edition-appropriate clock. For v0.2, `generated.by` records the
  current content producer even when a retained legacy timestamp remains the document's sole clock;
  definition installs use the same explicit metadata opt-out. The producer requires an OKF actor (`human:<id>`, `process:<id>`, or
  `<producer>/<version>`); `superbee_updated_by` remains the separate revision and sync-attribution
  extension. Existing imported actor spellings remain readable, but a meaningful engine mutation
  replaces them with the resolved actor or `process:superbee` when the mutation is unattributed;
  candidate frontmatter cannot self-declare the mutation actor. A create-only definition install
  using the source-comparability opt-out may retain valid source-declared provenance.
- `doc verify` appends one OKF v0.2 `verified` event (`{by, at}`) for the resolved actor and is
  not a meaningful content change: `generated` is untouched. Consumers read a bare `verified`
  mapping as a one-element list and derive one trust tier (unverified, machine-confirmed,
  human-reviewed) through core's `trustTier`; `status`, `list --fields trust`, `home`, and the UI
  header all use that one derivation.
- In v0.3, `doc write` creates a new document and `doc update` edits an existing document.
  Whole-file replacement through Hosted Sync and document deletion require an observed version.
  Reviews stay in history and count toward trust when they follow the latest meaningful edit.
- A Kind convention may declare an optional `order` (a finite number). It survives round trips
  through the convention serializer and orders Kinds in registry iteration and listings: declared
  orders first, ascending, ties by convention id, then the undeclared by id. A bundle declaring no
  `order` iterates and lists exactly as before. A non-numeric `order` is a registry warning and the
  convention keeps no order. It is a convention field only, never a reserved instance field.
- A Kind convention a recipe installs or evolves carries `x_recipe`: recipe id, version, declared
  convention count (and, only for a recipe that carries Connectors, the declared Connector count),
  a digest of the recipe's parsed content, a digest of the convention as written,
  and the integer version of the digest rules. The recipe lifecycle writes it in the same
  compare-and-swap write as the convention and ignores it when comparing a convention to its
  source; every other reader treats it as an unknown key that survives round trips. Evolve puts
  back a locally removed declaration only when restoring it widens the Kind (an optional field, an
  enum value, a description, a link type, or a type that passes the instance scan); a removed
  required field, section, terminal value or inbound expectation blocks it until restored by hand,
  and a locally added declaration blocks it until the recipe adopts it. A change to `order` never
  shows as `diverged`.
- `connectors/` holds `type: Connector` declarations, parsed by core, installed and evolved by
  recipes as definitions with the same stamp, never instances. Their sources live under
  `record_sources` because OKF v0.2 reserves `sources`; no top-level Connector key may be an OKF
  field. Evolve replaces a Connector only when its recipe wrote it and nobody changed it since.
- A recipe-created `Reference` carries the same deterministic `x_recipe` ownership stamp in its
  create-only write. Evolve can replace its content only when the same recipe's readable stamp
  proves it has not changed locally. A genuinely unstamped Reference can adopt a stamp only when
  it equals the selected recipe source now; this establishes present ownership, not a historical
  version. Differing legacy, foreign-owned, malformed-stamp and locally changed assets remain
  blocked. Missing assets still require `recipe add`; View pairs are not upgraded by this path.
  Reference content keeps installed generation provenance and local placement while the shared
  mutation policy advances clocks and attributes the writer. Evolution exposes separate optional
  `reference_assets` rows/counts; `definitions` and their counts still mean conventions/Connectors,
  while top-level `ready`, `changed` and `writes` now cover the whole operation. The existing
  `installedRecipes` projection remains convention/Connector state, not proof of every asset.
- Generated internal links use relative bundle-relative Markdown hrefs. External URLs pass through;
  concept IDs remain canonical and bundle-relative.
- YAML timestamp scalars retain their source strings in v0.2, including the legacy `timestamp`
  extension. Default/v0.1 decoding keeps its historical top-level `timestamp` normalization.
  Storage revision time and meaningful-change time are different clocks.
- In v0.2, one shared authoring validator checks standard field shapes and values independently of
  Kind strictness on create-only, overwrite, and patch (including creation on absence). It checks
  input before automatic metadata or no-op detection, then the final candidate before storage.
  Optional families stay optional: strings for title/description/resource, string-list tags,
  draft/stable/deprecated status, source mappings with nonempty resources, and verification events
  with valid actors and timestamps (including one bare mapping). Source authors are nonempty
  strings, including team identities; source usage counts are finite nonnegative integers as a
  Superbee authoring policy. Usage windows permit optional from/to bounds. Source IDs need not be
  unique. Unknown types, fields, and nested producer properties remain preserved.
- Computation fields are standard only on `Attested Computation`: creating or retyping to that
  type requires a nonempty runtime. Parameter rows require string name/type and permit an optional
  boolean required flag; executor/attester mappings check present standard children without
  inventing mandatory children, runtime enums, or parameter-type enums.
- Newly supplied or changed standard timestamps must name a
  real ISO-8601 date and time with an explicit UTC offset (`Z` or a numeric offset). One core
  validator covers `generated.at`, `verified.at` (bare mapping or list entries), `stale_after`,
  `sources[].last_modified`, and `usage_window.from`/`to` at the root and within source entries.
  Validation runs before automatic generation-clock replacement and no-op detection. Automatically
  produced timestamps use UTC `Z`; accepted explicit offset spellings keep their meaning.
- Unchanged imported invalid values remain editable. Existing source and verification rows may be
  preserved, reordered, removed, or accompanied by valid new rows. An edited row is newly authored
  and must have valid standard values; copying an invalid row does not grant another legacy
  allowance. The same row policy covers computation parameters and uses each fresh CAS head.
  Unchanged malformed imported `generated` containers survive unrelated edits verbatim and can
  be explicitly repaired or removed. A newly authored generated mapping needs a valid `by` on
  the final candidate; the engine may fill an absent actor but cannot hide an explicitly invalid
  actor supplied by the caller.
  Existing generation clocks still advance on meaningful content edits under the normal policy.
  Raw core/wire imports preserve source values. This does not validate arbitrary extension fields,
  log heading dates, or change the legacy v0.1 `timestamp` normalization contract.
- The same edition-aware clock parser decides v0.2 freshness and create seeding. A usable legacy
  `timestamp` must be an explicit ISO instant; raw imports retain ambiguous values. Normal creates
  with an unusable legacy value seed `generated.at` without rewriting that value. A Kind-required
  legacy timestamp defaults only when absent in v0.2. The write operations manage `timestamp`: no CLI
  write authors it, and a caller sending it is refused. `status` separately reports `invalid_legacy_timestamps`
  only when a present legacy timestamp is the effective clock; a selected `generated.at` takes
  precedence even when malformed. These are Superbee extension semantics, not new OKF requirements.
- `status` reports invalid standard v0.2 timestamps with field paths under `invalid_timestamps`;
  the existing `invalid_stale_after` report remains available. Repair from evidence of the intended
  instant, or remove an optional value; no offset is inferred and no migration runs automatically.
  v0.2 freshness does not interpret a zone-less meaningful-change clock as a host-local instant.
  UI dates use the browser/system time zone to display explicit instants; ambiguous imported
  strings remain literal. Hosts may retain their legacy `timestamp` display compatibility for
  finite epoch-millisecond numbers and YAML offset-less timestamps interpreted as UTC, while
  preserving the stored values. This does not change authoring validation, `generated.at`,
  freshness, query ordering, or the local UI policy. There is no bundle time-zone setting.

The external specification is supporting evidence, not the only discovery route. The committed
section and core edition tests are the offline fallback. The fixture at
`examples/sample-bundle/references/okf-spec.md` is explicitly a v0.1 interop reference; it is not a
cross-edition or current-product authority.

### Kind conventions

Kind conventions are bundle-authored, opt-in schemas consumed through the one core registry. A
convention document must have `type: Convention` and live under `conventions/`; a Convention
document outside that prefix is deliberately not discovered. This keeps a conventions-free bundle
behaviorally unchanged and makes an empty registry load a cheap prefix query.

Malformed convention documents are skipped with collected warnings rather than aborting the whole
load. When multiple documents declare the same `governs` value, the first document by ID wins. The
command layer builds the registry at most once per invocation and passes it to kind-aware commands;
engine reads and writes never load it implicitly. Validation reuses core's heading and freshness
primitives rather than defining parallel parsers or clocks. Convention seeding belongs to generic
CLI recipes, never to `initBundle` or another engine special case.

A convention may declare value types in `fields.types` (`field: type`) from one closed vocabulary
owned by `KIND_FIELD_TYPES` in `packages/core/src/kinds.ts`: `date`, `datetime`, `https-url`,
`https-url-list`, `integer`, `number`, `boolean`, `slug`, `string-list`, `latitude` and
`longitude`. `kindFieldTypeProblem` is the one predicate; `datetime` is exactly `parseIsoInstant`
and `https-url` is read by the WHATWG `URL` parser. An unknown type, or a type on a field the Kind
does not declare, is a convention warning and the entry is skipped. A wrong value, or `null`, on a
typed field is a `KIND_FIELD_TYPE` validation warning with the enum's write posture; an absent
field is not checked. `fields.values` may restrict any scalar type and checks each item of a
`string-list` without the arity rule; on an `https-url-list` it is a convention warning. Flag and
form text converts through `kindFieldInputValue` in browser-safe `@superbee/core/kinds`. Domain
composites such as opening hours, phone numbers or money stay in recipe or site tooling.
`recipe evolve` may add a `fields.types` or `fields.values` entry when the instance scan is clean;
its additive merge refuses changing or removing one. Outbound link declarations apply only to edges from the exact declaring `governs` type;
reusing a label from an unrelated or ungoverned source does not impose that declaration. Target
Kind and cross-bundle alias checks still apply to matching sources, and case-variant suggestions
use only their source Kind's labels. It may add outbound link types after checking
existing edges from that source Kind, and inbound expectation labels (`expects_inbound`) as status graph lint only;
missing expected links never block writes or evolution. Inbound additions require an unchanged
recipe baseline because a whole-definition stamp cannot distinguish a new label from a locally
removed expectation. Removing or retargeting an installed
relationship label remains blocked, including aliases normalized by the convention parser.

Conventions may declare `deprecated: { fields: [...], values: { field: [...] }, links: [...] }`.
Core's separate transition owner refuses newly authored deprecated usage through an explicitly
admitted registry even on lenient writes, while preserving unchanged legacy usage and permitting
cleanup. Stored usage is informational in `status`, not strict conformance debt. Recognized invalid
policy keeps its Kind visible and refuses admitted writes. Evolution requires an unchanged readable
same-recipe ownership baseline to add lifecycle metadata; policy/declaration removal remains blocked.
Raw/wire imports and intentionally empty-registry recipe asset writes retain their existing posture.
See [recipe lifecycle policy](packages/core/RECIPES.md#deprecating-declarations) for eligibility,
qualified-edge identity and the limits of registry admission. No scan/write atomicity is implied.

## Findings and commitments

A discovery must land in the shared row table for its defect class. The project bundle document
`docs/boundary-finding-routing` names those homes; when no row can represent a finding, repair the
table instead of adding a one-off test that will be rediscovered later.

A specification statement is not a work commitment. A `VIOLATED` statement describes a defect and
an `UNKNOWN` statement describes missing evidence; neither commits anyone to resolve or accept it.
Before a release proceeds, every release-relevant `VIOLATED` or `UNKNOWN` statement must link to
either:

- a Task that commits the work and carries its release disposition; or
- a recorded acceptance decision that identifies the exact statement/version, owner, rationale,
  residual risk, and release scope.

Use the selected bundle's `conventions/task` and `conventions/review` for record shape; do not copy
their field definitions here. Record acceptance as a `subject_kind: process` Review that targets the
exact statement version; its Verdict states the accepted release scope and residual risk. The
person tagging a release performs this one-hop check before pushing the tag.
Missing, stale, unavailable, or unqueryable evidence is not an approval.

Recurring defect classes are API-design feedback. Move the invariant into one owning primitive so
callers cannot recreate the mistake; add the new case to the shared agreement table.

## Assurance

Assurance tracks residual risk after standing checks:

- Trivial documentation, metadata, dependency, or test-only corrections with no consequential
  mechanism change need author validation and relevant automated checks.
- Behavior-preserving changes with a mechanical parity contract need Builder -> one independent
  provenance-centered review. The reviewer samples the contract and proves it red once; add QA only
  if the contract cannot cover reachable state or the review finds drift.
- Ordinary code changes need independent exact-SHA review and the repository gate. Add dedicated QA
  when the remaining risk or review findings warrant it.
- New or changed high-risk mechanics - security, concurrency, destructive writes, migrations,
  deployment, remote selection, or replay/recovery - require Builder -> independent review ->
  adversarial QA -> merge decision.

Review always precedes QA when both are required, and both precede merge. Reviewers may escalate or
recommend de-escalation, with the reasoning recorded; splitting or relabeling work does not lower
its actual tier.

The selected bundle's `conventions/review` is the sole schema authority for Review records. Follow
it for exact-target identity, evidence, findings, survived attacks, and verdicts rather than
repeating those fields here.

### Review process

- Review code in an isolated checkout at the exact commit. Review immutable document versions at
  their exact version.
- A risky mechanic and its adversarial test ship in the same reviewed unit.
- Reuse current exact-SHA CI evidence. Audit builder evidence, sample the load-bearing part, and run
  one meaningful red probe; reproduce the full gate only when provenance or drift is in doubt.
- Separate empirical findings from reasoned ones and report survived attacks so approval is
  calibrated. A documented command was executed only when the emitted characters were run without
  substitution.

## Assurance evolution

Review and QA stages change through evidence, never silent habit:

1. Select the five most recent completed units of the same change type and assurance stage within
   the previous 180 days. Fewer than three comparable Review records is insufficient evidence.
2. Query those Review records and persist the exact selection at
   `research/assurance-<change-type>-<stage>-<YYYY-MM-DD>`, with a report of verdicts, blocking and
   non-blocking findings, survived attacks, unresolved risks, and defects first found by the stage.
   Keep zero-finding records in the denominator.
3. Review that report as a `subject_kind: process` Review. Its Verdict records exactly one decision:
   keep, thin, expand, or retire the named stage for the named change type, with rationale, owner,
   effective date, and reversal trigger.
4. Link the process Review to the report and supersede the prior decision when one exists. Apply the
   change only after both records exist at exact immutable versions.

No records, an unavailable query, an unpublished report, a missing decision, mixed change types, or
an incomparable stage leaves the current assurance stage unchanged. "Verified" and "proven" remain
testable claims regardless of stage history.

## Generated artifacts

Generated bytes have one source. Change the source, run its generator, and commit both in the same
unit. Use the owning drift check (including `npm run check:skill -w superbee` for the npm Agent
Skill). After a merge or policy change, also inspect the generated prose semantically: byte parity
cannot detect a source sentence that became false.

Never hand-edit a generated target to make a drift check pass.

## Mutation testing

Mutation testing measures suite sensitivity on demand; it is not a merge gate. From a clean tree,
build at the repository root, then run `npm run mutation:core` or `npm run mutation:cli`. Stryker
runs in place; if interrupted, inspect `.stryker-tmp` before recovery. Use `npm run
mutation:survivors` to extract named surviving gaps from existing reports.

The scheduled and manually dispatched mutation workflow publishes survivor summaries. Route a
recurring survivor through the finding and commitment process above rather than chasing an
undocumented score.

## Project records

The project bundle owns Tasks, Plans, Research, Reviews, roadmap state, and durable context. Use the
Superbee CLI and the bundle's own Conventions when that bundle is available. Claim work with the
Task convention's compare-and-swap transition before building it; record the exact commit and
evidence when the unit closes. Move byte content between repository and bundle with product
`promote`/`pull` operations, not model retyping.

Bundle writes and code commits are separate delivery channels. Builders write phase-boundary
context notes but do not sync. The orchestrator reviews and syncs bundle changes. Code goes through
a feature branch, PR, CI, applicable review and QA, and the protected merge queue.
