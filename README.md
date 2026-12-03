<img src="assets/superbee-mark-256.png" alt="" width="96" height="96">

# Superbee

Superbee is a local-first, user-owned workspace where people and agents build durable, shared
knowledge. That knowledge is a folder of markdown files, called a bundle, in the Open Knowledge
Format (OKF).

Agents forget everything between sessions, overwrite each other's work, and keep what they know
out of sight of the people they work for. With Superbee, an agent writes what it learns, decides
and plans into the bundle through a small command-line tool; the next session, another agent or a
teammate picks it up from there. Every write is attributed and versioned. An edit can name the
version it read; if someone changed the document since, the edit is refused instead of overwriting
their change. Because the bundle is plain
markdown, you can read it in any editor, review it in git, and take it with you.

Superbee is for developers who work with coding agents and want that knowledge to outlast the
session, and for anyone building tools on an open, file-based knowledge format.

**Status: prerelease.** Superbee is pre-1.0: commands and formats can change between releases.
See [Status](#status).

## Install

Superbee needs a supported Node.js 22, 24, or 26 release (22.14.0 minimum) on macOS, Linux or
WSL2. On native Windows, use Node.js 22.17.0 or later in the 22 line, 24.2.0 or later in the 24
line, or Node.js 26.

```sh
npm install -g superbee
```

Until the first stable release, install the current prerelease: `superbee@next`.

This installs one self-contained executable, `superbee`, with no runtime dependencies. Stable
releases are published on npm's `latest` tag and prereleases on `next` (`superbee@next`).
[Install and agent setup](docs/install-and-agent-setup.md) covers Windows, the optional agent
integrations, and upgrading from `@holaxis/aslite` (finish with `npm uninstall -g @holaxis/aslite`).

## Quickstart

This takes about five minutes. It creates a bundle, writes two documents, links them, searches,
and opens the bundle in your browser. Run it in an empty folder. The output shown is trimmed.

**1. Create a bundle.** The `work-tracking` recipe adds a Task Kind, a document type with declared
fields.

```sh
mkdir superbee-demo && cd superbee-demo
superbee init --create-only --recipe work-tracking --dir .superbee
```

```yaml
init: ok
root: /home/you/superbee-demo/.superbee
recipe: work-tracking
```

**2. Write two documents.** Every write records who made it. Set an actor once for the session:

```sh
export SUPERBEE_ACTOR=process:quickstart-agent
superbee new "Task" ship-parser --title "Ship the markdown parser" --progress_status todo
superbee doc write notes/parser-design --type Note --title "Parser design" \
  --body "We parse frontmatter first, then the body. Tables are out of scope for v1."
```

```yaml
new: written
kind: Task
id: tasks/ship-parser
type: Task
note: id prefixed with the 'Task' kind's path → 'tasks/ship-parser' (you passed 'ship-parser')
version: "sha256:b197c3c5392c360ece44c624b4ae9df0478af931198f90a32f863e333114775a"
```

`process:quickstart-agent` is an advisory example actor identity; replace it with the actual actor
identity (`human:<id>`, `process:<id>`, or `<producer>/<version>`).

**3. Link them, and see the backlink.**

```sh
superbee link add tasks/ship-parser notes/parser-design --text "design"
superbee link show notes/parser-design
```

```yaml
id: notes/parser-design
exists: true
outbound_count: 0
outbound: []
backlink_count: 1
backlinks[1]{from,text}:
  tasks/ship-parser,design
```

**4. Search, update and list.**

```sh
superbee search frontmatter
superbee doc update tasks/ship-parser --progress_status in_progress
superbee list --type Task
```

```yaml
count: 1
docs[1]{id,title,progress_status,priority,assignee}:
  tasks/ship-parser,Ship the markdown parser,in_progress,"",""
```

**5. Look at the files.** The bundle is just markdown:

```sh
cat .superbee/tasks/ship-parser.md
```

```markdown
---
type: Task
title: Ship the markdown parser
superbee_progress_status: in_progress
generated:
  by: 'process:quickstart-agent'
  at: '2026-12-03T03:28:41.183Z'
superbee_updated_by: 'process:quickstart-agent'
---
[design](../notes/parser-design.md)
```

OKF reserves `status` for a document's lifecycle, so a Task's workflow state is stored as
`superbee_progress_status`.

**6. Open it in your browser.**

```sh
superbee ui
```

`ui` serves the bundle on a loopback-only address and prints a URL to open. You can read every
document with its links and backlinks, and launch the bundle's Views. Press Ctrl-C to stop it.

From now on, every command finds the `.superbee/` folder from anywhere in the project, the way git
finds `.git`. Each command's `--help` is its full reference, and `superbee --help` lists them all.

## How agents use it

In everyday use you rarely type these commands. You bring source material or intent to your agent
in the tool you already use, and the agent organizes, types, links, and updates the bundle through
`superbee`. The commands above are the plumbing, not a manual data-entry workflow. Output is
structured and compact, and errors carry a small, stable set of exit codes, so agents can act on
responses without parsing prose.

Agents reach Superbee through two doors:

- **The CLI and its Agent Skill.** The skill is a set of instructions your agent loads that teaches
  it the commands. Ask your agent to "Run `superbee setup` and follow its instructions": setup
  installs the skill, and optionally a session-start hook, for Claude Code, Codex or OpenCode, one
  approved step at a time.
- **The MCP app.** An optional MCP app opens documents and interactive Views inside AI clients
  that support MCP apps. It is installed separately: see the
  [MCP app guide](https://github.com/Holaxis-ai/superbee-plugins/blob/main/apps/mcp/README.md).

## Concepts

[Concepts](docs/concepts.md) explains each of these with examples.

- **Bundle.** A folder of markdown files with YAML frontmatter, by convention `.superbee/` at your
  project root. It holds every document, the Kinds that describe them, and any Views.
- **Document.** One markdown file. Its id is its path without `.md`, and its only required field is
  `type`. Every version has a content hash. Pass it to `doc update` or `doc delete` as
  `--expected-version`, and a concurrent change makes the command fail with `STALE_HEAD` instead
  of being lost.
- **Kind.** A document type with declared fields, allowed values and link labels. Kinds are
  documents in the bundle (`conventions/`), so the bundle describes its own structure.
- **Link.** An ordinary markdown link between documents; its text is the label. Backlinks are
  derived, never stored.
- **View.** A self-contained HTML page stored in the bundle, such as a dashboard or a task board,
  that `superbee ui` runs in a sandboxed frame. A View can read the bundle live and can change it
  only through a write you confirm.
- **Recipe.** A folder of definitions that adds Kinds, and optionally Views and reference
  documents, to a bundle. Four are built in: `context-notes`, `work-tracking`, `roadmap` and `site`
  (`superbee recipes` lists them). See [Recipes](docs/recipes.md).
- **Sync.** A bundle stays on your machine until you share it. `superbee sync --establish` shares
  it on a separate `board` branch of your project's existing git repository, and `superbee sync`
  exchanges changes with teammates. See [Sharing a bundle with git](docs/sharing-and-sync.md).

**Hosted Superbee** is an optional service. The CLI's Hosted commands (`login`, `checkout`,
`publish --to hosted` and others) work with it; everything above works without an account.

**OKF.** The [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format)
is an open specification for knowledge stored as markdown with YAML frontmatter. Superbee writes new bundles as OKF 0.3. It reads and writes bundles that declare 0.1,
0.2 or 0.3 and keeps each one at its declared edition; `superbee init --okf-version 0.2` creates a
bundle for an older reader.

## Packages

Most people install only `superbee`. The other packages are libraries for building on Superbee.

| Package | What it is | Who installs it |
| --- | --- | --- |
| [`superbee`](packages/superbee/README.md) | The CLI, with its Agent Skill | Everyone who uses Superbee |
| [`@superbee/core`](packages/core/README.md) | The engine: reads and writes bundles, Kinds, links and versions | Developers embedding bundles in their own Node, browser or Worker code |
| [`@superbee/operations`](packages/operations/README.md) | Each operation defined once, with its schemas and refusal codes | Developers building a new door, such as a server |
| [`@superbee/server`](packages/server/README.md) | The wire protocol as a fetch-style router | Developers serving a bundle over HTTP with their own authentication |
| [`@superbee/cli`](packages/cli/README.md) | The CLI's command runtime as a library | Tools that embed Superbee's commands |
| [`@superbee/view-host`](packages/view-host/README.md) | The host side of the View protocol | Apps that run Views |
| [`@superbee/browser-local`](packages/browser-local/README.md) | A browser working copy of a bundle | Browser apps that edit bundles offline |
| [`@superbee/markdown-renderer`](packages/markdown-renderer/README.md) | Bounded markdown rendering for bundle documents | Apps that display bundle documents |

All packages share one version number. Other folders under `packages/` are private workspaces
bundled into the CLI.

## Documentation

- [Concepts](docs/concepts.md)
- [Install and agent setup](docs/install-and-agent-setup.md)
- [Sharing a bundle with git](docs/sharing-and-sync.md)
- [Recipes](docs/recipes.md)
- [Move a team's Git board to hosted Superbee](docs/move-a-team-board-to-hosted.md)
- [View protocol](docs/VIEW-PROTOCOL.md), for View authors
- [Operations](docs/architecture/operations.md), the layer every door calls
- The CLI's [AXI contract](packages/superbee/AXI-CONTRACT.md): its output and exit-code guarantees
- The implemented [wire protocol](docs/WIRE-PROTOCOL.md)
- [Bundle Descriptor v1](packages/bundle-descriptor/README.md) and
  [Site declarations](packages/publication/SITE-MANIFEST.md), for tools that read bundles
- [Examples](examples/): a sample bundle, an example recipe with a View, and a Views demo

## Status

Everything is pre-1.0, and breaking changes are possible between releases.

More settled:

- The engine and its storage seam, covered by a broad test suite, with filesystem, memory and wire
  backends producing identical version tokens.
- The CLI surface: structured output, counts and truncation with escape hatches, idempotent
  writes, and a small, stable set of exit codes.
- Project discovery: a `.superbee/` folder or a `.superbee.json` binding resolves the bundle for
  any agent on any machine.

Still early:

- Views and the local web UI work, but authoring is agent-driven HTML rather than a builder.
- Recipe composition: preparing sets of local recipes works; dependency solving and migrations
  do not exist yet.
- Wire protocol v0.1 is evolving.
- Richer graph rules (cardinality, cross-link constraints, automation) are not built.
- OKF itself is young; Superbee tracks its changes.

## Contributing

Bug reports, documentation fixes and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md)
explains how to build and test the repository (no private access is needed) and what review to
expect.

## Security

Report a suspected vulnerability privately through a
[GitHub Security Advisory](https://github.com/Holaxis-ai/superbee/security/advisories/new), not a
public issue. [SECURITY.md](SECURITY.md) has the full policy.

## License

Apache-2.0 © 2026 Holaxis
