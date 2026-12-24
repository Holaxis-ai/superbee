# Sharing a bundle with git

A bundle is local until you share it. This page covers sharing it through your project's git
repository: the `board` branch, `superbee sync`, conflicts, and the settings for unusual setups.
[Concepts](concepts.md#local-shared-and-hosted) explains where this fits.

## Finding the bundle

The conventional `.superbee/` folder at the project root is discovered with zero configuration,
the way git finds `.git`: every command runs bare from anywhere in the project tree. When the
conventional folder does not fit:

- **Project binding.** `.superbee.json` is a committed local pointer (`{ "bundle": "<path>" }`) to
  an out-of-tree directory and beats the conventional folder. A URL-valued binding is refused: use
  `checkout` for a hosted bundle or `--dir` for a local one.
- **Private workspace.** The bundle lives outside the repository (for example,
  `~/superbee-workspaces/<name>/`); a git-excluded binding points at it, and nothing enters the
  repository.
- **Personal catalog.** Register any local bundle under a label so it is visible when an agent
  starts outside that project. The catalog is explicit and machine-local: it never crawls, clones,
  or creates an ambient active workspace. Resolve a label to a path, then pass that path to an
  ordinary command:

  ```sh
  superbee catalog add personal --dir ~/superbee-workspaces/personal
  superbee catalog list
  superbee catalog resolve personal --field path
  superbee catalog remove personal   # forgets the label; the folder is never touched
  ```

An explicit `--dir` always wins, then a `.superbee.json` binding at or above the current
directory, then discovery of an enclosing or conventional bundle.

## The board

`init` always makes a LOCAL bundle. `sync --establish` is the one-time, explicit act that shares
it: it publishes the bundle on a dedicated `board` branch in the project's existing `origin`
repository. It is never automatic, so a bare `sync` never publishes a bundle nobody asked to share.

The remote repository must already exist: Superbee creates and pushes only the `board` branch,
never the repository that contains it. Before sharing, determine whether the intended remote
repository exists, then whether `origin/board` exists:

- If the repository does not exist, someone with the right to create it does so outside Superbee.
- If the repository exists and has no `board` branch, run `superbee sync --establish`. It needs
  push access to that repository and permission to create a branch there.
- If `origin/board` already exists, join it with ordinary `superbee sync`.
- If the remote check fails, both facts are unknown: diagnose the URL, network, HTTPS or SSH
  identity, visibility, and read access before trying to establish anything.

Once a board exists (here or on a teammate's clone), plain `sync` is everyone's setup and ongoing
command: a fresh clone's first `sync` provisions the board from origin, and later runs commit your
changes, pull your teammates', and push. It never touches your code files. A project with a local
bundle but no shared board reports its local-only state (changes stay on this machine) and points
to `--establish`. If origin cannot be checked, sync reports the shared-board state as unknown and
waits for a retry instead of recommending publication.

**If you see a `board` branch** in a repository that uses Superbee: that is the shared board, an
orphan branch carrying only the bundle, written by `superbee sync`. It never merges into `main` (it
shares no history with it, by design). Protect it the way you protect `main`: enable delete and
force-push protection on `board` in the repository settings. Sync only ever appends commits to it.

Establishment appends both recognized bundle directories (`.superbee/` and the older
`.agentstate-lite/`) to the root `.gitignore` and reports that uncommitted edit. Ordinary sync makes
the same reported repair when it finds either entry missing.

A new `.md` file whose name no document can have, such as one with a backslash in it or in a folder
named like `spec.md`, is held like a document with broken frontmatter: `sync` sends nothing, names the
file and exits 5. Rename it and sync again.

## Conflicts

When a document changed on both sides, sync converges: your teammate's version is kept, and yours
is saved to an export file. `sync --inspect --doc <id>` shows both and prints what to run next. Use the
printed commands: each names the saved copy you were shown, so it cannot settle a different one.

- **Keep theirs:** run the printed `sync --resolve take` command.
- **Anything else:** edit the document to the result you want, or write it again if it was deleted, then
  run the printed `sync --resolve revise` command, and `sync`.

Any other file (a JSON snapshot, say) works the same way by its path. For `index.md` and `log.md`,
merge what you need from the saved copy by hand, then delete it. Until a conflict is settled, `status` reports it as needing a decision.

`sync --show-incoming` and, on a Git board, `--resolve keep` were removed; each names its replacement
when used. A hosted checkout still takes `--resolve keep`.

## A bundle committed with your code

Bundles committed directly to a code branch are supported as the IN-TREE mode: board documents
travel with your normal commit, push and pull. `sync --pull-only` fetches the branch's upstream and
reports incoming board changes, and a full `sync` refuses with guidance. To read an incoming document
before you pull, use Git: `git show <upstream>:<path>`, such as
`git show origin/main:.superbee/tasks/example.md`.

`sync --establish` converts such a project to a dedicated board branch. It prints a preview first,
and `--yes` executes: it publishes the board branch from the folder's current files and prepares a
cleanup commit on a side branch that you open as a pull request. The folder leaves the code branch,
and the board takes over after the merge.

## Checking pushes with a gate

A clone can hold its own pushes to a check: `git config superbee.syncGate '<command>'` makes `sync`
run that command on the rebased board (the exact commit it would push) before every push that sends
commits. A failing gate pushes nothing, keeps your work committed locally, and exits 5
(`GATE_FAILED`) with the gate's output. The gate learns what it judges from
`SUPERBEE_BOARD_UPSTREAM_SHA` and `SUPERBEE_BOARD_HEAD_SHA`, and exactly that head is pushed. Keep
the gate's code outside the board: a script inside it runs whatever a teammate last pushed. When
another writer pushes between the rebase and the push, sync re-fetches, rebases, re-runs the gate
and retries (up to 5 attempts) instead of failing.

## More than one board in a repository

A repository whose `board` branch is taken can carry further named boards, each on its own
`board-<name>` branch (lowercase letters, digits and hyphens). The branch declares itself with a
committed root file, `.superbee-board.json`:

```json
{ "schema": 1, "branch": "board-research" }
```

Work on a named board from a standalone clone of that branch (`git clone --branch board-research
<url>`); `superbee sync` there commits, rebases onto and pushes `origin/board-research` and never
touches `origin/board`. A named board can start from existing history: branch it, add the root
`index.md` (with `okf_version`) and the marker in one commit, and push it with tracking
(`git push -u origin board-research`). A clone whose branch is renamed, or whose marker names
another branch, is refused rather than synced. The conventional `.superbee/` worktree beside your
code always uses `board`.

## Where sync keeps its state

With no override, board state uses the host's normal private state location
(`~/.superbee-state/sync` on macOS and Linux, `%LOCALAPPDATA%\Superbee` on Windows). For a git
board in a sandbox with a read-only home, set `SUPERBEE_BOARD_STATE_DIR` in the trusted launcher to
an absolute, private, persistent directory outside git checkouts. Give the agent write access to
that directory and the checkout, and keep using the same directory after a restart. Reusing it
across clones keeps each clone's state and conflict copies separate. On macOS and Linux, use
owner-only permissions (`0700`).

The pending marker helps session start recognize a board. The cursor and awareness cache feed
change summaries and automatic-pull freshness checks. If the sandbox denies writes to these
records, a safe explicit pull can still finish, and its receipt reports the git changes it can
verify. Saved conflict copies are required for recovery: if they cannot be saved, a sync that needs
them leaves the local work in the checkout and reports how to restore access.

Local `superbee search` keeps one index file per bundle under `~/.superbee-state/search-index`
(never in the bundle). That folder is derived, grows with the number of bundles searched, and is
safe to delete.

Board-reading commands (`list`, `doc read`, `status`, `home`, `link show`) pull automatically when
the board state is more than about five minutes old: silently, bounded to about two seconds, and
never pushing. Set `SUPERBEE_NO_AUTOPULL` to any value to turn this off.

## Hosted Superbee

Hosted Superbee is an optional service with its own sharing model. To move a team's board there,
see [Move a team's Git board to hosted Superbee](move-a-team-board-to-hosted.md).
`superbee sync --help` is the complete reference for every flag on this page.
