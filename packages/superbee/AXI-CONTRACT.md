# Superbee AXI contract

This file is the repository authority for Superbee's agent-facing CLI interaction contract. It
owns the meaning of the ten numbered AXI rules used by `packages/superbee`; implementation comments,
command help, and tests are evidence of that contract, not competing definitions.

The contract applies to every public CLI command. Human-only presentation surfaces may choose a
different format when their command help says so, and byte-channel commands deliberately reserve
stdout for raw data. Those are explicit exceptions, not permission for an ordinary command to
return unstructured prose.

## Numbered rules

1. **Structured by default.** Ordinary success output is a stable record: TOON by default, with
   compact JSON when `--json` is offered. Plain-text help and explicitly selected raw byte/value
   channels are the exceptions. Output keys and ordering are part of the observable interface.
2. **Make the common scan small and uniform.** List-like commands project a bounded, uniform row
   schema that covers the common case in one call. They report total result counts and provide an
   explicit projection escape hatch rather than dumping bodies or arbitrary fields. `link show`
   reports both `outbound_count` and the derived `backlink_count`; its backlink rows stay inline
   with the concept detail rather than requiring a second client-side count.
3. **Make detail complete without flooding context.** A detail read exposes all relevant metadata,
   but previews large bodies only up to a documented bound and points to a byte channel for the
   complete value. A byte channel must keep receipts and errors off its stdout payload.
4. **Aggregate before making the agent assemble.** Orientation and health commands compute the
   useful whole-bundle summary themselves: totals, grouped counts, recent rows, and actionable next
   steps. Do not require an agent to issue and join a series of low-level reads for routine context.
5. **Represent empty, partial, and unavailable states honestly.** An empty result is successful and
   explicit. Skipped, truncated, stale, unreadable, offline, and unavailable data must be named;
   they must not masquerade as an empty result or as fresh complete truth.
6. **Translate failures into a small stable taxonomy.** Ordinary CLI failures render a structured
   TOON error envelope on stdout, even when `--json` was requested, and use tool-native codes with
   the stable `0/1/2/4/5/6` exit taxonomy. Dependency wording, stacks, and noisy transport text do
   not become the interface. For `doc read --out -`, stdout remains raw bytes and every error
   envelope goes to stderr. The legacy `mcp` command reserves stdout for existing stdio clients and
   sends its migration diagnostic to stderr.
7. **Minimize ambient instruction and emit runnable, correctly scoped next steps.** Keep one live
   command/help authority; prefer defaults that cover supported hosts; name the selected bundle or
   remote when it matters; and emit commands that can actually run from the installed artifact.
   Persistent SessionStart installation covers Claude Code, Codex, and OpenCode. It uses a verified
   global executable (a direct absolute launcher when no managed bin is on `PATH`), never an `npx`
   network launch. Install/uninstall ownership is exact generated or recognized historical content,
   never a marker substring or filename alone.
8. **No arguments means live orientation, not a manual.** The bare command identifies the tool and
   leads with cheap live project/bundle context when available. The command index follows that live
   content. `--help` remains the deliberate manual route.
9. **Bound repeated rows and teach at the point of use.** Repeated output has a default cap, exposes
   total versus shown counts, and names the all-results escape. Put the smallest useful next command
   next to the result that motivates it rather than front-loading a general tutorial.
10. **Identify the tool and focus help on the selected verb.** The home view identifies the exact
    running Superbee artifact before live data. Top-level help is an index; each leaf's `--help`
    describes that leaf and does not dump unrelated family commands.

## Retired paths

A retired path is refused with its exact fix, through one owner:
`packages/cli/src/deprecation-notices.ts`. A retired environment name (`AGENTSTATE_LITE_ACTOR`, `ASLITE_NO_UPDATE_CHECK`, `AGENTSTATE_LITE_NO_AUTOPULL`) set without its
`SUPERBEE_*` replacement stops every command before any work with `USAGE`, exit 2, `details.code`
`RETIRED_ENV` and the names in `details.retired_env`; beside its replacement it is ignored.
`AGENTSTATE_LITE_REMOTE` once chose a remote server when a bundle command had
no `--dir`; it refuses with `RETIRED_ENV` there and is ignored beside an explicit `--dir`, as it always
was. `SUPERBEE_API_KEY` is read by nothing and is ignored. The envelope goes where the command
puts its errors (stderr for `mcp` and the byte and raw value channels). `session-start`,
`turn-end` and bare home never refuse: home shows a `retired_env` line and skips the update check
and automatic pull. A `.agentstate.json` project binding is refused at the level where the walk
finds it with `USAGE`, exit 2, `details.code` `RETIRED_PROJECT_BINDING` and the file in
`details.binding`; home shows the same text as `project_binding_error`.
A pre-v2 source plugin pointer (the single GitHub record 0.4.3 wrote) is refused by `source plugin
list`, selection and any registration or removal of another plugin with `USAGE`, exit 2 and
`details.code` `RETIRED_SOURCE_PLUGIN_POINTER`. Registering or removing `github` replaces it; the
accepted snapshot it named stays on disk.

The v0 remote client and its reference server command are removed. `--remote` where a command's
parser reads a flag (never an option's value, never after `--`) stops the command before any work with `USAGE`, exit 2, `details.code` `RETIRED_FLAG` and
`details.input` `--remote`; `superbee serve` does the same with `RETIRED_COMMAND` and `details.input`
`serve`. The help names `checkout` for a hosted bundle, `--dir` for a local one and the last release
that still has the old server. A URL-valued project binding is
refused with `RETIRED_URL_BINDING` and the file in `details.binding`; no refusal echoes the URL.
`session-start` and `turn-end` never refuse. See `packages/cli/test/local-only-cli-integration.test.ts`.

`sync --show-incoming` and its `--body-out`, and `sync --resolve keep` on a Git board, are refused with
`USAGE`, exit 2, `details.code` `RETIRED_FLAG` and the spelling in `details.input`. The help names
`sync --inspect --doc <id>` (or `git show <upstream>:<path>` for a file with no conflict) and the
`--resolve revise` sequence. A hosted checkout keeps `--resolve keep`.

## Standing mutation invariant

All public mutations are idempotent at their advertised semantic boundary. Repeating a request that
has already reached its intended state succeeds without duplication or a new revision; an absent
delete is a successful `deleted:false`. This does not weaken compare-and-swap: a caller that supplies
an expected version still receives a conflict when that premise is stale, even if the requested
content would otherwise be a no-op. No refusal prints a write or delete command holding a version
the caller has not read. `delete --doc-key <id>.md` is `doc delete <id>`, with the same answer.

`doc field <action> <document-id> <field-name>` makes collection scope explicit: `add` and
`remove` change one tag or source, `edit` patches one selected source, and `replace-all`
replaces the complete supported list. `edit` and `replace-all` require an observed version.
`set` and ordinary `doc update` refuse implicit list replacement, including nested lists;
`doc update` accepts one value per dynamic field flag. `add`, `remove` and `edit` support only
`tags` and `sources`; `replace-all` also replaces a field the document's Kind declares as
`string-list` or `https-url-list`, stored in the order given and checked strictly against the
Kind (a repeated member is `KIND_FIELD_TYPE`). Core's `unset` field action, which removes an
optional field and refuses `type` and a field the Kind requires (`KIND_FIELD_MISSING`), is not
offered by `doc field`: `doc field unset` is a usage error naming complete-document replacement.
Source selectors refuse ambiguous matches. Receipts report the field/action scope, and errors
identify the corrective action. See `test/doc-field.test.ts` and `test/kind-arity.test.ts` for
membership, stale-version, selector, and arity evidence.

## Cross-bundle links are additive

Cross-bundle (`okf://<alias>/<path>.md`) output never changes the report of a bundle that has no
`docs/dependencies` and no `okf:` href. `status` adds `cross_bundle_links`,
`cross_bundle_unresolved` and `cross_bundle_unchecked` only for a bundle that has one or the
other, and its `dependencies`, `dependency_problems`, `cross_bundle_unresolved_rows` and
`cross_bundle_link_type_violations_rows` tables are each omitted when empty and capped like every
other row list (rule 9). `unresolved_links` and `link_type_violations` stay local-only.
`link show` lists qualified links in a separate `qualified_outbound` table with its own
`qualified_outbound_count`; `outbound_count` keeps counting local links. No command reads another
bundle unless `--with` or `--with-deps` names it (rule 5: an unbound alias is reported as
`unchecked`, not as resolved or broken). Exit codes are unchanged. Evidence:
`packages/cli/test/cross-bundle-cli.test.ts`.

## The sync gate covers both homes

A sync gate declared with `git config superbee.syncGate '<command>'` judges what `sync` would
send in a Git board clone and in a hosted checkout alike. A hosted checkout reads the key from Git
configuration as seen from its folder, never from the bundle's documents or the host. It runs
after the pull and before anything is sent, only when the run has something to send. A failure
sends nothing: no document and no front page. The edits stay in the checkout, and sync exits 5
with code `GATE_FAILED` and the gate's facts in `details.gate`. A Git configuration that cannot be
read fails closed the same way (`reason: gate_config_unreadable`). Only the bytes the gate judged
are sent: a front page edited after it ran waits as a `paused` row (`changed_since_gate`) for the
next sync's gate. A receipt names a gate that passed
(`gate: passed: ...`). With no gate declared, the receipt has no `gate` key and is otherwise
unchanged. Evidence: `packages/cli/test/hosted-sync-gate.test.ts` and
`packages/cli/test/sync-gate-retry.test.ts`.

## One Git sync per board folder

A Git `sync` holds one lock per clone for its whole run, so two syncs over one board folder never
overlap. A sync that finds another one running waits up to 15 seconds, or about 250 ms under a
deadline (the turn-end hook), then exits 0 with a skipped receipt: `status: skipped`,
`reason: sync_busy`, `holder_pid`, `waited_ms`, and help saying the documents stay in the folder
for the next sync. Document writes are ordered around the steps that move worktree files (stage and
commit, merge and move, fast-forward), never inside them.

Sync does not update a file in the board folder that was saved since its last commit, whichever program
saved it: the edit is committed and sent, stays in place, or becomes a saved copy the receipt names.
Git first writes the arriving files into a folder of sync's own, and sync then puts each in its place
by a rename, right after a last look at the file there. A save is missed only in the instant between
that look and that file's rename, or when a program opened the file before it and writes after it.
If saves keep arriving, sync stops after 5 attempts with RUNTIME `reason: folder_kept_changing`
(exit 1). A file Git ignores that a teammate's file or folder would replace is CONFLICT
`reason: ignored_file_in_the_way` naming the `path` (exit 5) on a full sync and on `--pull-only`; a
background pull leaves the board as it is and its command succeeds.

Sync creates, replaces and removes files only through folders that are really in the board folder, never
through a link, and only at paths Git itself checks out. An arriving file moves nothing when something else is in its place or on
the way to it, in the folder or only staged, or when two files need one place on this disk because it ignores letter case: CONFLICT
`reason: path_taken` naming the `path` (exit 5). The help says to rename one of two files the board has, and never to move one out. A
full sync first commits a file of your own that is there, which usually settles it as a conflict.

Every file in the folder is always whole: the last commit's version, the arriving one, or a person's
own. An update that cannot finish is undone and commits nothing (`reason: move_failed`, exit 1). One
that was stopped is undone by the next sync, background pull or document write, before anything else.
Undoing takes back only what the update itself did: a path that holds exactly the arriving version, or
is absent where the teammate deleted it, goes back to the last commit. A file a person has since
changed, shortened, emptied, renamed or deleted stays as they left it, and so does one they committed.
While another branch is checked out, or a rebase, merge, cherry-pick, revert or `git am` is unfinished, a
stopped update waits and nothing is touched; the next command after that undoes what is left of it.
Until then sync commits and moves nothing there either, since the files may be the stopped update's: on
another board's branch CONFLICT `reason: stopped_update_waits` naming the `branch` (exit 5). When another
Git process keeps the undo from finishing, sync is GIT_BUSY (exit 1) and the next command finishes it.
Until an update can be undone, for example while the folder cannot be written to, no sync or document
write goes on. `--pull-only` and background pulls update the folder in this same way. Not covered: a
document that had just arrived is not there again until the next sync brings it, and a program other
than superbee that reads the folder after a stop sees arriving versions that no commit here has yet.
A person's Git hooks do not run for the merge or the update.

When both sides have commits, sync merges the two boards once, as each side left them, and what is local
lands on the shared board as one commit. A single local commit keeps its message, author and date.
Several become one that lists their subjects and has the author and date of the newest: `board: <n> local
commits`, or `board: local work that includes a merge`. Local commits that already hold the shared board
are sent as they are. An edit somebody made and took back before sharing it changes nothing, and
neither does one of a teammate's that local commits took in and reverted. Where both changed the same
lines, or one has a file where the other has a folder of that name, the shared version stays and the
local one becomes a saved copy. A commit somebody makes while sync updates the folder can replace the
local text with the arriving one; its copy then stays, and the receipt names it as a conflict. A document
is its path: one renamed on one side and edited on the other is a conflict at the old path. When both
boards had merged each other by hand before, a file changed since can be reported as a conflict that is none. Joining two
edits of one file needs Git 2.38 or newer; an older one is refused with RUNTIME `reason: git_too_old`
(exit 1), only when both sides changed the same file, and the local commits stay.

Sync never rebases in the board folder. A Git rebase it finds there, a person's or one an older
version was killed in, is refused with CONFLICT `reason: rebase_in_progress` and left as it is; the
help gives the commands that end it and says which edits they discard. An unfinished merge,
cherry-pick, revert or `git am` there is CONFLICT `reason: unfinished_git_operation`, with the same kind of help.
So is a file Git still lists as conflicted when none of these is in progress, as a stopped `git stash pop`
leaves it; the message names the files.

A board folder always holds the whole board. Sync creates it that way even when the project's own checkout
is sparse, and refuses one made sparse since with CONFLICT `reason: sparse_checkout`. A Git repository of
its own inside the board folder is CONFLICT `reason: nested_repository`, since Git would share a pointer to
it and none of its files; one the board already points to is left alone. Each is refused before anything is
committed, with the way out in the help, and a refused repository also unstages what was staged.

A lock whose holder is gone but cannot be reclaimed is CONFLICT `reason: lock_orphaned`, naming the
lock to delete. Evidence: `packages/cli/test/sync-folder-lock.test.ts` and
`packages/cli/test/sync-live-edits.test.ts`.

## Kind field types are additive

A Kind that declares no `fields.types` renders byte-identical output: `status`, `kinds`,
`new "<Kind>" --help`, `doc update`, `doc write` and `doc field set` are unchanged for it,
including when the Kind carries `x_*` keys such as `x_field_types`, which core ignores. A Kind
that declares types adds a `types` map to its `kinds` row and `; type: <t>` to each typed field
line of `new "<Kind>" --help`. A wrong value, or `null`, on a typed field is `KIND_FIELD_TYPE`,
counted in the existing `kind_warnings` and `conformance_debt`; `status` gains no key. The write
policy is the enum policy: `new` and strict writes refuse, `doc write` warns, and the overwrite
ratchet refuses a new violation. Exit codes are unchanged. `recipe evolve` is excluded from this
guarantee; see the next section. Evidence: `packages/cli/test/kind-field-types-golden.test.ts` and
`packages/cli/test/kind-field-types.test.ts`.

## Value descriptions are echoed on write

`new`, `doc update`, `doc write` and `doc field set` add a `guidance` table
`{field,value,description}` only when a write newly sets an enum value whose governing Kind
declares a `fields.value_descriptions` entry for it. `field` is the logical authoring name, so
workflow state is `progress_status` whatever coordinate stores it. The key is omitted when empty,
so a write that changes no described value renders a byte-identical receipt; an unchanged value, a
no-op and a refused write never carry it. Guidance is advisory and never refuses or alters a
write. Exit codes are unchanged. Evidence: `packages/cli/test/value-guidance.test.ts`.

## Recipe evolve may add field types and enums

This is an intentional behavior change for every bundle, typed or not. `recipe evolve` may add a
`fields.types` entry, or a `fields.values` entry on a field the installed Kind already declares,
when every existing instance conforms. Before, an enum added to an installed field was refused as
`RECIPE_EVOLUTION_NON_MONOTONIC`; now it is planned, and its plan, `added_paths` and plan token
change accordingly. When existing documents would violate an added entry, the plan has one
`RECIPE_EVOLUTION_RESTRICTION_VIOLATED` blocker per entry: `id` is the Convention, `field` is
`fields.types.<f>` or `fields.values.<f>`, and the message names up to ten violating documents and
counts the rest. Changing or removing a type or an enum stays refused by the additive merge
(`RECIPE_EVOLUTION_REPLACEMENT_UNSUPPORTED`, `RECIPE_EVOLUTION_REMOVAL_UNSUPPORTED`), and an enum
on an undeclared field stays `RECIPE_EVOLUTION_NON_MONOTONIC`; its message now says to declare the
field in `fields.required` or `fields.optional` first, so that plan's text and token change too. Apply recomputes the plan and
refuses a stale token, but it does not bind instance versions into the convention write, so a
document written after that recomputation becomes conformance debt that `status` reports. Plans
for recipes that add neither entry were byte-identical, tokens included, until the recipe install
stamps below changed every plan. Evidence: `packages/cli/test/recipe-evolve-golden.test.ts` and
the `recipe evolve` tests in `packages/cli/test/recipes.test.ts`.

## Recipe install stamps

This is an intentional contract change for every recipe. Every convention `recipe add` creates or
`recipe evolve` writes carries an `x_recipe` stamp, written in the same compare-and-swap write as
the convention: the recipe `id` and `version`, `of` (how many conventions the recipe declares),
`source_digest`, `definition` (a digest of the convention as written) and `digest_rules`. It
records no actor, time or plan token. The recipe lifecycle's comparisons ignore the key; every
other reader treats it as an unknown `x_` key, so `kinds` output is unchanged.

`recipe evolve` plans gain a top-level `writes` after `changed`, each definition row gains `stamp`
(`current`, `stale`, `foreign` or `missing`), and `counts` gains `stamp_writes`. `action` and
`changed` keep their content-only meaning; the write set is every content update plus every
convention whose stamp is `stale` or `missing`, and a `foreign` stamp alone is never rewritten. A
current stamp whose `definition` disagrees with content whose definition digest equals the digest
of the recipe's own convention plans as `stale`, so the next apply re-stamps it; a local reorder,
duplicate or other edit stays `diverged`. A
ready plan with `changed: false` and `writes` above zero has an apply command: it records stamps
only, which is how a bundle from before stamps gets them. Plan tokens change for every recipe,
because each definition's `stamp` and the recipe's source digest enter the token input. The apply
reports `recipe: evolved | stamped | already current`, `changed: true` whenever anything was
written, `definitions[]` rows of `id`, `changed` (a content update), `stamped` (this apply wrote
the row) and `version`, and `counts` of `updated`, `stamped` and `unchanged`; interrupted and
postcondition errors carry the same rows. A repeated apply after success writes nothing.

Evolve puts back a locally removed declaration only when restoring it widens the Kind (an optional
field, an enum value, a description, a link type, or a type that passes the instance scan). A
locally removed required field, section, terminal value or inbound expectation blocks the plan
(`RECIPE_EVOLUTION_NON_MONOTONIC`, `RECIPE_EVOLUTION_TERMINAL_CHANGE` or
`RECIPE_EVOLUTION_RELATIONSHIP_CHANGE`) until restored by hand, and a locally added declaration
blocks it (`RECIPE_EVOLUTION_REMOVAL_UNSUPPORTED`) until the recipe adopts it or it is removed by
hand.

`recipe add` refuses before any write when the bundle holds a different document at one of the
recipe's targets that this recipe did not write at an older version (a hand edit, another recipe's
document, or one no recipe wrote): `ALREADY_EXISTS` (exit 5), `details.blockers`
(`["target_conflict"]`) and `details.conflicts` (the document ids), and a `help` saying to change
or remove them. A convention this recipe wrote at an older version is kept for `recipe evolve`.

`recipe add` gains a top-level `stamp` after `changed`: the worst of its conventions' stamps, and
`commands.plan_evolution` whenever it is not `current`. With a bundle, `recipes` adds
`installed_count`, `installed` (one row per stamped recipe: `state` of `installed`, `partial`,
`diverged` or `unknown`, `version`, `source_digest`, `conventions`, `of`, and `records`,
`missing`, `missing_ids`, `diverged` or `unknown_rules` when they apply), `unstamped_count`, a
capped `unstamped` list with `unstamped_help` (plus `unstamped_shown` and `conventions_all`, a
command listing every convention, when the list is capped), and a descriptive
`stamp_help` when any row is not `installed`; the built-in rows and every existing key are
unchanged. Exit codes are unchanged. Definition digests, installation comparisons and convention
body evolution share the same normalization: CRLF is read as LF and the storage rule supplies a
missing final newline (including an empty body). Equivalent installed bodies are retained; real
body changes still require manual review. Exact plan and write guards still bind raw document
versions, so changing line endings after planning makes the plan stale. Evolve
places new values in the recipe's declared order for field lists, enum/terminal lists and sections,
so direct and intermediate upgrades converge. An insertion that preserves every installed value's
relative order needs no historical proof. Reordering existing values requires a readable stamp
proving that the same recipe still owns the unchanged definition; an unproven reorder or duplicate
is preserved and blocks with `RECIPE_EVOLUTION_LIST_ORDER_UNPROVEN`. Existing removal and terminal
membership restrictions remain; unrelated extension arrays keep their existing merge behavior.
Occurrences explicitly repeated by the selected recipe are retained to match fresh installation;
unproven local duplicates remain preserved and blocked.
Evidence:
`packages/core/test/recipe-lifecycle.test.ts`,
`packages/cli/test/recipe-evolve-golden.test.ts`, the stamp tests in
`packages/cli/test/recipes.test.ts` and `packages/cli/test/hosted-definition-writes.test.ts`.

## Recipe connectors

For every recipe that carries no Connector, `recipe add`, `recipe evolve` and `recipes` are
unchanged: the stamps, source digests, plans and plan tokens they write and read are
byte-identical to the release before connectors. A recipe whose manifest declares `connectors:`
(a list of `connectors/<slug>.md` paths, under `content_policy: definitions-only`) carries
`type: Connector` declarations, parsed by core; a malformed one fails the parse with
`details.connector` (`id`, `code`, `path` and `count`, the first refusal and how many there were).
A Connector's sources live under `record_sources`, since OKF v0.2 reserves `sources`.

Every stamp such a recipe writes, on its conventions and its Connectors alike, gains
`connectors: <n>` after `of`, which keeps counting conventions; a release that predates the key
reads the recipe as `installed`. `recipe add` checks each Connector's sources against the Kinds the
bundle will hold before any write and otherwise refuses with `USAGE`, `details` of `recipe`,
`connector`, `source`, `kind`, `code` and `fields`, and a `help` naming what to declare. Its
receipt gains `connectors` rows (`id`, `changed`, `source_differs`) after `docs`, and `counts`
include them. In `recipe evolve`, each Connector is a `definitions` row after the conventions, with
`governs: Connector` and empty `added_paths`. A changed Connector replaces the installed document
whole, and only when this recipe's stamp holds and its definition digest shows nobody changed it;
an unchanged one under a new version is a stamp-only write, as is an unstamped one equal to the
recipe's. A Connector a person edited, an unstamped one that differs, another recipe's Connector
and one whose digest rules this release does not read each block with
`RECIPE_EVOLUTION_REPLACEMENT_UNSUPPORTED` at `/`, a document of another type at its id with
`RECIPE_EVOLUTION_IDENTITY_CONFLICT`, a missing one with `RECIPE_EVOLUTION_ASSET_MISSING`, and a
target Kind the plan would leave unable to take its mapping with `RECIPE_EVOLUTION_CONNECTOR_TARGET`
(its `field` a JSON pointer into the Connector). With a bundle, `recipes` reads Connectors under
`connectors/` beside the conventions: a recipe with connectors adds `connectors` (how many carry its
stamp) and `connectors_of` (how many it declares) after `of`, its `records` count `connectors`, an
unstamped Connector is listed in `unstamped`, and `stamp_help` gains a Connector sentence when such
a row is not `installed`.

In a hosted checkout, `recipe add` and `recipe evolve` read the recipe first and refuse a recipe
carrying a Connector before the bundle is read or written, whatever the host says about model
changes (unstated, refused or allowed), with `FORBIDDEN`, `details.reason: "connectors"`,
`connectors` and `connectors_total`, and `help` "keep this recipe for local and Git bundles until
hosted workspaces can enable Connections", never publish advice. The precedence is: the connector
refusal; then the model-change refusal (`not_syncable` with the publish advice when the host has
not said, `definitions_refused` when it refused); then, for a person the host allows, the View,
Reference and reserved-Kind refusals. A recipe without connectors gets the refusal it always got
in each state, byte for byte; because the command now reads the recipe before refusing, a recipe
that cannot be read reports that first. `recipe add` also adds a Connector sentence to
`foreign_help` when another recipe's stamp owns one of its Connectors. Exit codes are unchanged.
Evidence:
`packages/core/test/recipe-connectors.test.ts`, `packages/cli/test/recipe-connectors.test.ts`, the
Connector rows in `packages/cli/test/hosted-definition-writes.test.ts` and
`packages/cli/test/error-boundary.test.ts`, and the unchanged
`packages/cli/test/recipe-evolve-golden.test.ts`.

## Recipe evolve plan tokens leave out the source

This is an intentional contract change for every recipe. A `recipe evolve` plan token no longer
binds the recipe's `source` (for a folder, its path on this machine); the recipe's `source_digest`
already binds what it declares. The same recipe found through any source now plans to the same
token, so a token is the same whichever door previewed it. Every plan token changes once; a token
printed by an earlier release is refused as `STALE_HEAD` and a fresh plan gives the new one. Plans
keep `source`, and nothing else in a plan, a receipt or a written document changes. `recipe evolve`
now runs as the `recipes.preview-evolution.v1` and `recipes.apply-evolution.v1` operations of
`@superbee/operations`; its output, errors and exit codes are otherwise unchanged. A plan or
receipt of any byte size still prints. One the command cannot present (past 10,000 JSON values,
far beyond any recipe today) fails `RUNTIME` with `details.code` (`result_too_large`, or
`write_outcome_unknown` with `details.write_state` for an apply that may have written) and a
`help` saying what to do next; for an apply that is to run the plan again without `--apply`.
Evidence:
`packages/cli/test/recipe-evolve-golden.test.ts`, the token test in
`packages/core/test/recipe-lifecycle.test.ts` and `packages/cli/test/recipe-evolve-operations.test.ts`.

## Recipe index installs

`recipe add <id> --index <path-or-https-url>` installs a recipe listed in a published
`recipe-index/v1` index, and `--cookbook` installs every recipe a cookbook names. Without
`--index`, `recipe add` is unchanged. The CLI reads raw bytes from a local path through the guarded
ingress read, refusing a listed file whose real path leaves the index directory, or from an https:
URL with redirects refused. Each read has its own size and time cap, and one command has one 60 s
deadline and one 16 MiB byte budget across the index and every file. Any other scheme, and an https:
URL carrying a username, password, query string or fragment, is `USAGE` with `details.reason` `RECIPE_INDEX_SCHEME_REFUSED`
before any request; credentials are never echoed. Core verifies each recipe against its pinned
`files_digest` and `source_digest` and decodes it as strict UTF-8 before the bundle is opened, and a
cookbook is verified whole before its first write. A member can still fail on what the target bundle
already holds after earlier members are written; the error names `failed_recipe` and
`installed_before_failure` in `details`, and a rerun converges once the reported cause is fixed. Refusals keep the taxonomy, with the Core code in
`details.reason`: a digest mismatch is `INTEGRITY_MISMATCH` (exit 1) and names the failed pin in
`details.digest` (`files_digest` or `source_digest`); a timeout, a network failure, an HTTP 5xx or the
deadline is `TRANSIENT` (exit 1); a missing file, an HTTP 4xx, an escape, a budget overrun, invalid
UTF-8 (`RECIPE_INDEX_ENCODING_INVALID`), a cookbook whose members install the same target
(`RECIPE_INDEX_COOKBOOK_CONFLICT`, with `details.conflict` naming both members and the shared ids),
a recipe that cannot be stored (`RECIPE_MALFORMED`), frontmatter the limits refuse on read or on
write (`RECIPE_INDEX_FRONTMATTER_REFUSED`, with `details.frontmatter`) and index format, path and lookup refusals are `USAGE` (exit 2). An unknown id's `help` is one runnable `recipe add` for the first listed id, and
`details.available` lists up to ten ids with `shown` and `total`. A single-recipe receipt adds
`source_digest`, `designation`, `maintainer`, `designation_note` and `index` (`source`, `location`)
to the existing receipt. A cookbook receipt is `cookbook`, `title`, `designation`, `maintainer`,
`designation_note`, `changed`, `index`,
one `recipes` row per member (`id`, `version`, `source_digest`, `designation`, `maintainer`,
`recipe`, `changed`, `counts`, and `warnings`, `foreign_ids` or `evolution_help` when present),
`install_note` and `help`. `designation` (`supported` or `community`), `maintainer` and the
cookbook `title` are the index publisher's statements, shown for discovery and never verified. Nothing about the index is
persisted. Evidence:
`packages/core/test/recipe-sources.test.ts`, `packages/cli/test/recipe-index.test.ts` and the
`--index` row in `packages/cli/test/private-state-bundle-boundary.test.ts`.

## Frontmatter limits

Core parses all frontmatter and YAML field input through one bounded loader, and every
frontmatter write is checked against the same limits before anything is stored. Stored
frontmatter it cannot accept fails with `RUNTIME` and `details.frontmatter.code`:
`FRONTMATTER_MALFORMED` for invalid YAML, or `FRONTMATTER_TOO_LARGE`, `FRONTMATTER_TOO_DEEP`,
`FRONTMATTER_ALIAS_LIMIT` or `FRONTMATTER_CYCLE` when a limit refuses it, plus
`details.frontmatter.document` when the document is known. A write whose frontmatter the reader
would refuse, YAML given to `doc field --from-file` that a limit refuses, and a recipe folder whose
frontmatter is refused or a recipe from `recipe add --index` whose frontmatter is refused are `USAGE`
with the same code; `recipe validate` reports it as the
diagnostic's `frontmatter_code`. Evidence: `packages/core/test/frontmatter-limits.test.ts`,
`packages/cli/test/doc-field.test.ts` and the frontmatter rows in
`packages/cli/test/error-boundary.test.ts`.

A hosted document this client cannot store stops neither `checkout` nor `sync`. The receipt carries
a `held` row whose reason is the document's `FRONTMATTER_*` code, `status` is `incomplete`, and the
command exits 5 as for any held row. The document is not placed, the rest of the bundle is, and
local edits to other documents are sent. It is read again on every later sync, so once it is
repaired where it is stored the next sync places it. It never reads as a deletion, and an edit of an
older copy in the folder comes back as a conflict. `status`, a repeated `checkout` and `publish` name
the same holds, and `export --in-place` refuses them as it does other held files unless
`--keep-unsent` is given, which leaves them out and lists them as `held_paths`. A checkout whose local
store holds a record it cannot read stops before sending or placing anything: every hosted verb
refuses with exit 5 and `details.reason` `store_damaged`, naming the documents and their codes, its
help says to copy out unsent edits and make a fresh checkout, and `status` reports
`state: store_damaged`. `sync --inspect` on such a conflict, the root
`index.md` included, carries `remote.unstorable` with the `code` and `message`, and
`remote.full_version` and `take_unavailable` say what cannot be shown or taken. `--resolve take` is
refused with exit 5, `details.reason` set to the code, and nothing changed; `keep` sends your version
against the version inspected. Evidence: `packages/cli/test/hosted-sync-unstorable.test.ts` and
`packages/browser-local/test/pull-unstorable.test.ts`.

A Git board's saved conflict copy stays reported until it is settled. The copies themselves are the
record: there is no separate list. While one is unsettled, `status` reports `sync.state:
needs_decision` (`behind` and `diverged` keep their names) with `sync.conflicts` and
`sync.conflict_ids` and `sync.saved_copies`, `session-start` and `home` carry a `saved_conflicts`
line, and `sync` and `--pull-only` list rows in `saved_conflicts` with `next` and a one-command
`discard`, counting them in `conflicts`. Only a new conflict exits 5: a copy from an earlier run
does not change the exit code, make `publish` refuse (its preview counts `saved_copies`), or make
turn end sync or block. A `discard` is the `--resolve` verb that leaves the document as it is, or
`rm` of the copy when the person deleted the document. A copy is settled by `--resolve`, by removing
its file (a body companion left behind is ignored), or when the file's text is the document's apart
from engine stamp lines; the next full `sync` removes such a copy. A lost claim race is settled the
same way: a copy whose text differs from the document only by the one-line owner field its Kind
declares is not listed, and the next full `sync` removes it and reports it once in
`lost_claims_settled`, with the current `owner` and the copy's `your_owner`, on its receipt or its
new conflict's `details`. Any other difference in the text stays listed, including a comment, an
inline comment or multi-line value on the owner field, a state field, and a reordered key. A repeat
conflict on one document keeps every earlier copy, the new copy landing beside it, except that bytes
matching a saved copy are that copy; each conflicted file gets one saved copy per sync run, the
final local version when the local tip has the file, otherwise the last stop's copy, and racing
processes saving a copy each keep theirs. Copies are kept per clone folder, so a known limit is that
moving a clone leaves them under the old key, unreported. `--inspect` and `--resolve` take a
document's copies oldest first, name the rest in `other_copies`, and a `take` while another copy
waits leaves the document alone. `--resolve` takes `--copy`, a digest of a saved copy's bytes, and
settles exactly that copy: every printed command has it, and a row's `saved_at` and `discard` are about
one and the same copy. Without it, or with one that is no longer there because the command ran twice or
someone else settled that copy, it is CONFLICT `reason: copy_not_named` (exit 5) and changes nothing.
It takes the locks a `sync` and a document write hold, and is GIT_BUSY when one outlasts the wait. Each new conflict row's `next` and the error's help, which turn end
repeats, name `--inspect`. It shows both versions and where each is, `claim_lost` and
`frontmatter_differs` as facts, and two choices: `take`, or `revise` after editing the document to
the wanted result (or writing it again if it was deleted), then `sync`. `--resolve revise` exits 5
while the document equals its upstream version and does not hold the copy, with no clock involved,
so after a merge is pushed the copy settles with `take`, which then leaves the document unchanged. A
`take` that would erase a document differing from upstream by more than engine stamps first saves it
as a new copy, named in `unsent_edit_saved_at`, and `--inspect` says so. Text comparison needs a
lossless decode on both sides, so bytes that decode the same are not treated as equal. A copy that
cannot be compared, such as one whose upstream version is too large to read, never stops a sync: it
stays listed with a `note` and only removal offered. A file that is not a document takes the same
verbs by its full path and is settled byte for byte: `--inspect` reports `kind: file` and each
side's `bytes` and `sha256`, with `content` only when the bytes decode losslessly (otherwise
`binary: true`). A folder is no file: where the teammate has one at that path, or a file where its folder
was, their side reads as deleted and `take` leaves what is there. When the teammate has a file and
something else is in its place here, `take` exits 5 with nothing changed and `details.reason`
`not_a_regular_file`. Its row's `next` and `discard` name the verbs; a reserved
file keeps the hand merge. Evidence: `packages/cli/test/sync-git-conflict-files.test.ts`,
`packages/cli/test/sync-git-conflict-visible.test.ts` and
`packages/board-git/test/saved-copies.test.ts`.

In a local bundle or Git board, one unreadable document does not stop whole-bundle reads: `list`,
`query`, `search`, `index generate`, `link list`, `link show`, `status` and `kinds --coverage`
skip and report it. With `link list --from`, `skipped` covers unreadable documents encountered
among the selected sources and targets. A target-only query still checks every potential source.
`view list` leaves unreadable documents out. `doc read`, `doc update` and `doc field` on that
document fail with the same `RUNTIME` error. Editing its frontmatter in the file or
`doc delete <id>` clears it.

A `.md` file whose name no document can have (a backslash or a control character in it, or a folder
named like `spec.md` above it) is such a document: its `reason` says to rename the file, and its `id`,
the path without the `.md`, is one no command takes. A Git `sync` holds a new one as it holds broken
frontmatter: it sends nothing, names the file in `held_documents` and exits 5. One already on the board
stops nothing and can be edited, renamed or removed. Broken frontmatter in a hidden folder, which no read looks into, holds nothing. Evidence:
`packages/core/test/bundle-path.test.ts`, `packages/cli/test/document-names.test.ts`.

## Document import

`doc import` copies documents from a declared, bound bundle with new ids, rewritten links, a
`sources` entry on each and a Promotion record, or several when the selection is too large for one.
Without `--apply` it reads only and prints the plan with a `plan_token`; `--apply <token>`
recomputes the plan from fresh reads and writes only if the token still matches. Writes are
create-only. `--refresh <record-id>` follows the same plan and apply steps, writes each copy only if
it is still the version the plan saw, and reports a copy edited since the record wrote it as a
`target_edited` conflict unless named with `--overwrite` or `--skip`. `--resume <record-id>`
finishes an interrupted run. Hosted checkouts are `USAGE`.

Exit 5 codes: `TRANSFER_CONFLICT` (the plan has conflicts, with rows in `details.conflicts`),
`TRANSFER_PLAN_CHANGED` (the token no longer matches, with `details.expected_plan` and
`details.current_plan`), `TRANSFER_INTERRUPTED` (another writer created a target id; `--resume`
finishes the rest) and `TRANSFER_RESUME_CONFLICT`. Evidence: `packages/cli/test/doc-import.test.ts`
and `packages/core/test/document-transfer.test.ts`.

## Evidence map

Every numbered row has one help/source anchor and one behavioral test anchor. The repository test
`project-contract-docs.test.ts` reads this table, requires exactly ten correctly cased rows, and
fails when an anchor or its identifying text disappears.

| ID | Required behavior | Help/source evidence | Behavioral proof |
| --- | --- | --- | --- |
| AXI-01 | Ordinary output is structured TOON with an explicit JSON hatch; raw/help channels are declared exceptions. | `packages/cli/src/commands/setup.ts::Emit compact JSON instead of TOON` | `packages/cli/test/setup.test.ts::setup defaults to TOON rather than JSON` |
| AXI-02 | Lists use a uniform minimal schema, count matches, and explicit field projection; `link show` includes outbound and derived backlink totals inline. | `packages/cli/src/commands/list.ts::default schema is` `packages/cli/src/commands/link.ts::outbound_count/backlink_count always report the true` | `packages/cli/test/list.test.ts::list (unscoped): stays the minimal` `packages/cli/test/link.test.ts::link show --limit caps the outbound/backlink lists; counts stay the true totals (A5)` `packages/cli/test/link.test.ts::link show: backlink rows carry the citing link's text` |
| AXI-03 | Detail shows all fields, bounds body preview, and points to a stdout-safe byte channel. | `packages/cli/src/commands/doc/common.ts::A larger body arrives as` | `packages/cli/test/doc.test.ts::body truncation + --out byte-channel pointer` |
| AXI-04 | Home computes whole-bundle orientation rather than requiring client-side joins. | `packages/cli/src/commands/home.ts::render the local orientation view` | `packages/cli/test/home.test.ts::A1.1 dashboard: bundle present, docs>0` |
| AXI-05 | Empty/unreadable/offline states are explicit and distinct, and a truncated body preview identifies itself instead of passing as the complete body. | `packages/cli/src/commands/list.ts::result reports` `packages/core/src/body-replace-guards.ts::BODY_PREVIEW_TRUNCATION_MARKER` | `packages/cli/test/list.test.ts::definitive empty state` `packages/cli/test/doc.test.ts::a truncated body is named body_preview` |
| AXI-06 | Ordinary errors are structured TOON on stdout with the capped exit taxonomy; raw `doc read --out -` and legacy `mcp` launches reserve stdout and route errors to stderr. | `packages/cli/src/output.ts::Errors are ALWAYS TOON regardless of --json` `packages/cli/src/errors.ts::The 0/1/2/4/5/6 exit taxonomy is PRESERVED` `packages/cli/src/commands/doc/read.ts::makes the channel invariant unconditional` `packages/cli/src/deprecation-notices.ts::const stderr = argv[0] === "mcp"` | `packages/cli/test/arity-built.test.ts::must keep its reserved non-error channel byte-clean` `packages/cli/test/error-boundary.test.ts::error matrix: a CliError instance passes through` `packages/cli/test/doc-cli-integration.test.ts::built CLI: raw doc-read channels route early missing-id and unknown-option envelopes only to stderr` `packages/cli/test/local-only-cli-integration.test.ts::built CLI: an old MCP launch receives the installer link on stderr` |
| AXI-07 | Next steps are small, scoped, runnable; hooks cover all hosts with exact ownership. | `packages/cli/src/commands/hook.ts::Claude Code, Codex, AND OpenCode` | `packages/cli/test/session-start.test.ts::into all three runtimes; status/uninstall agree` |
| AXI-08 | Bare invocation renders live orientation before the manual. | `packages/cli/src/commands/home.ts::superbee home — render the local orientation view` | `packages/cli/test/home.test.ts::identity -> bundle -> commands` |
| AXI-09 | Repeated rows expose caps, counts, and a complete-result escape. | `packages/cli/src/commands/list.ts::0 = unlimited` | `packages/cli/test/list.test.ts::count=total, shown=cap` |
| AXI-10 | The artifact identifies itself and leaf help stays focused. | `packages/cli/src/reference.ts::for a specific command's full reference.` | `packages/cli/test/doc.test.ts::each doc verb's --help is focused` |

The mutation invariant is pinned independently because existing code uses both numbered-section
citations and the older `P6` shorthand; merging those labels would silently reinterpret the ten
rows above.

| ID | Required behavior | Help/source evidence | Behavioral proof |
| --- | --- | --- | --- |
| MUTATION | Repeating an already-satisfied mutation is a successful no-op without weakening an explicit CAS premise. | `packages/cli/src/commands/doc/common.ts::Idempotent: a patch that changes NOTHING` | `packages/cli/test/doc.test.ts::doc update: idempotent` |

## Related boundaries

- The HTTP storage seam is owned by the [wire protocol](../../docs/WIRE-PROTOCOL.md).
- Private vulnerability routing is owned by the repository [security policy](../../SECURITY.md).
- Command syntax remains owned by live `superbee <verb> --help`; this file defines interaction
  invariants, not a second command manual.

## Search

`search` ranks current local document text through core's search engine. It reports total
`count`, bounded `docs` rows (id, type, title, score, matched terms, excerpt), and `shown` when
the page is cut. Display text cells are capped at 80 characters; full content lives in
`doc read <id>`. `next_cursor` continues the same unchanged corpus, query and filters.
Query match/fallback/ignored terms, corpus counts, requested facets and empty-result guidance
remain visible. Empty results succeed with count zero. Invalid input or an unavailable remote
search is USAGE (exit 2), before local reads for malformed requests. `list` and `query` retain
their frontmatter-only behavior.

`search`, `op run documents.search.v1` on a local bundle and the View workspace's search share one
local source: core's search index kept on disk, one file per bundle folder under
`<state root>/search-index/`, never inside the bundle, with no corpus-size limit. That folder is
derived, grows with the number of bundles searched, and is safe to delete. The first search
of a bundle of 1,000 or more documents builds it and says so in one stderr line; later searches
print nothing. When the index cannot be used here (no `node:sqlite` or FTS5, an unusable state
root, a lock held too long), search falls back to the in-memory source with one stderr line naming
the reason; a refusal from the state root keeps its own reason and fix. stdout stays the answer. A query whose terms occur too often to rank is
`SEARCH_TOO_BROAD` (exit 2; retry with fewer or more specific terms). A bundle over the in-memory
bounds, reachable only on that fallback, is `SEARCH_TOO_LARGE` (exit 1, `details.limit` and
`details.index`, and the state root's `help` when it refused), never USAGE: no change to the
query fixes it. Both were `USAGE` (exit 2) before the disk index. Evidence:
`packages/cli/test/local-search.test.ts`.

## Integration authoring: inert validation and recorded tests

`recipe validate <path> [--readme] [--json]` uses core's recipe/Kind/Connector and shipped-profile
validators without bundle discovery, writes, credentials, network or executable module loading.
Reports contain `ok`, recipe identity/version, file/JSON-pointer diagnostics, Connector pin and
source class/hosts/method/path summaries; --readme adds an author template. Unknown profiles refuse.
Package acquisition is bounded and refuses secret-shaped text (including README), .env containers,
symlinks and special files without printing credential values. This is a tripwire, not secret proof.

`source test <recipe-path> --fixture <directory> [--profile <local.mjs>] [--json]` delegates to
core source-harness over MemoryBackend and a recorded transport. The version-1 fixture requires
exact per-run receipt/request/cursor/change/finding expectations. Missing required scenarios,
invalid expectations, unused/unscripted exchanges or failed core invariants are failures. Reports
contain `ok`, execution mode, profile, required/missing scenarios, per-scenario checks and safe
diagnostics; provider payloads and actual/expected values are never echoed. Both commands emit
their report and exit 2 on a completed invalid result, 0 only on a valid result (or help).

--profile is explicit execution of trusted local JavaScript, not sandboxed execution. Recipe and
fixture content never select executable modules implicitly. Live bind/run accepts built-ins and explicitly registered plugins, never the executable --profile path. The author guide is examples/references/author-an-integration.md (distributed as references/author-an-integration.md).


`source bind <feed-id> (--anonymous | --credential-env <NAME>) [--accept <digest>] [--dir <bundle>]`
previews resource, method/path, hosts, fields, profile/version and budgets without network/secret
reads. --accept revalidates that digest and atomically persists private consent. `source run
<feed-id> [--complete] [--actor <actor>] [--dir <bundle>]` refuses drift before credential reads,
executes the shared engine/overlay adapter with DNS-pinned HTTPS and emits an allowlisted summary.
Local/Git bundles only; no mirror creation, hosted target, scheduling or implicit credential lookup.
State is outside the bundle, private and atomically co-publishes observations and accepted tuples.
Stable reason codes include binding_missing, binding_changed, credential_missing, state_invalid,
state_persist_failed, read_policy_unapproved and source_busy within the existing exit taxonomy. Summary outcomes retain
engine retry semantics; no raw provider values, cursor or errors reach output. Normal provider
outcomes are reported as summaries with fixed allowlisted reason codes (unknown codes become
unclassified). After its one receipt, source run exits 0 for observed or deferred (retryable
continuation); credential_refused exits 4, not_found exits 6, refused/unsupported_content/too_large
exit 2, and provider_unavailable/failed exit 1. The handled CliError preserves the exit without a
second output envelope. Deferred is not a completeness claim. Malformed input, consent and
persistence errors remain CLI errors.

Source plugins are prepared externally and registered explicitly with `source plugin register
<built-folder>`. Preview and `--accept <digest>` operate on a bounded manifest,
standalone module and declared recipe bytes without importing code. Acceptance trusts local bytes;
a supported package name and digest do not authenticate publisher origin or sandbox execution.
`source plugin list` and `source plugin remove <plugin-id>` operate on inert private registration data.
Removal affects future selections; a run that already selected a generation may finish it.

`source bind` consent includes the accepted implementation digest and package identity. `source run`
compares that consent before module import, factory execution, spec qualification, credential lookup
or transport. Compatible plugin updates require explicit re-registration and feed rebind. A changed
binding resets observations and accepted tuples for reacquisition. Registration grants no feed
binding or credential reference. Recipe installation accepts `<plugin-id>:<recipe-key>`, including `github:source-feeds` and
`github:work-items` from the accepted inert snapshot; author validation and fixture testing use the
external source checkout's recipe folders. The author guide links the integration repository's
pinned Git checkout and build setup. Recipe validation reports plugin-specific spec checks
as deferred to source test/bind/run and never imports extensions.


A Connector request may opt into `read_policy: {contract: 1, kind: bound-get, ...}`. Its exact
endpoint/query read semantics require local operator review; GET alone does not establish them.
New-policy source bind preview and acceptance use inert selection/inspection, with no module,
factory or spec execution. Preview includes normalized read_policy scope/digest, declared permission
minima and the endpoint review requirement. Existing --accept consent pins these constraints;
any change requires rebind and acquired-state reset. Core defaults to read_policy_unapproved without
a matching explicit host assertion before callbacks/replay. Its credential hosts, header-provider
constraints, complete declared header set, resource bindings and query/paging rules remain enforced.
Anonymous provider headers grant no credential authority. Managed admission is separate. The
public recorded SourceFixture may forward explicit fixture-only approval; source test's JSON
schema has no such field and never auto-approves these policies. See the owning author guide.
