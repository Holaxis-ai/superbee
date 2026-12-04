# Concepts

This page explains the few ideas Superbee is built on. Each section shows a small, real example.
The examples come from a bundle made with the [README quickstart](../README.md#quickstart).

- [Bundle](#bundle)
- [Document](#document)
- [Kind](#kind)
- [Link](#link)
- [View](#view)
- [Recipe](#recipe)
- [Operations and doors](#operations-and-doors)
- [Local, shared and hosted](#local-shared-and-hosted)
- [How Superbee relates to OKF](#how-superbee-relates-to-okf)

## Bundle

A bundle is a folder of markdown files. It holds everything Superbee knows about a project: the
documents, the Kinds that describe them, and any Views. There is no database and no hidden state
inside the folder, so you can read it in any editor, diff it with git, or copy it somewhere else.

By convention a project's bundle is the `.superbee/` folder at the project root. Superbee finds it
from anywhere in the project, the way git finds `.git`. Any command also accepts `--dir <path>` to
name a bundle explicitly.

```text
.superbee/
  index.md                  # the bundle root: declares the OKF edition
  conventions/task.md       # declares the Task Kind
  tasks/ship-parser.md      # a document
  notes/parser-design.md    # another document
```

The root `index.md` names the edition of the Open Knowledge Format the bundle follows:

```markdown
---
okf_version: '0.3'
---
```

## Document

A document is one markdown file with YAML frontmatter. Its id is its path inside the bundle
without the `.md` extension, so `notes/parser-design.md` has the id `notes/parser-design`. The
only required frontmatter field is `type`.

```sh
superbee doc write notes/parser-design --type Note --title "Parser design" \
  --body "We parse frontmatter first, then the body. Tables are out of scope for v1."
```

```markdown
---
type: Note
title: Parser design
generated:
  by: 'human:ada'
  at: '2026-12-03T03:21:53.323Z'
superbee_updated_by: 'human:ada'
---
We parse frontmatter first, then the body. Tables are out of scope for v1.
```

Every write records who made it. `generated.by` is an OKF actor such as `human:ada`,
`process:nightly-import` or `<producer>/<version>`; set it with `--actor` or the `SUPERBEE_ACTOR`
environment variable.

In an OKF 0.3 bundle, `doc write` only creates: it refuses an id that already exists
(`ALREADY_EXISTS`). Edits go through `doc update`.

Every state of a document has a version, a hash of its content. `doc read` reports it as
`head_version`. Pass it to `doc update` or `doc delete` as `--expected-version`: if someone changed
the document since you read it, the command is refused with `STALE_HEAD` (exit code 5) and nothing
is written. Without `--expected-version` there is no version check.

```sh
superbee doc read notes/parser-design --field head_version
superbee doc update notes/parser-design --title "Parser design v2"   --expected-version sha256:71f5fc7e2f68dd8a52e6b00e9ace52033a054d33938417d5e62777bb5954973b
# a second edit from the same, now stale, read:
superbee doc update notes/parser-design --title "Parser design v3"   --expected-version sha256:71f5fc7e2f68dd8a52e6b00e9ace52033a054d33938417d5e62777bb5954973b
```

```yaml
error:
  code: STALE_HEAD
  message: "'notes/parser-design' has moved since --expected-version sha256:71f5fc7e… was read (current: sha256:99514c24…) — re-read and retry with the current version."
```

## Kind

A Kind is a document type with a declared shape: required and optional fields, allowed values,
link labels and a folder. Kinds live in the bundle itself, as `type: Convention` documents under
`conventions/`, so a bundle describes its own structure and the description travels with it.

```sh
superbee kinds
```

```yaml
count: 1
kinds[1]:
  - governs: Task
    required[2]: title,progress_status
    optional[3]: priority,assignee,description
    values:
      progress_status[5]: todo,in_progress,blocked,done,canceled
    links:
      "depends on": Task
    path: tasks/
```

`superbee new "<Kind>" <id>` creates a document of a Kind, puts it in the Kind's folder and checks
its fields:

```sh
superbee new "Task" ship-parser --title "Ship the markdown parser" --progress_status todo
```

A document whose type no Kind governs is still a valid document. `superbee kind draft "<Type>"`
proposes a Kind from existing documents of that type, and `superbee kind field` adds or removes a
field.

## Link

A link is an ordinary markdown link from one document to another. The link text is its label.
Superbee reads links from document bodies; backlinks are derived from them and never stored.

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

`link add` appends `[design](../notes/parser-design.md)` to the task's body, so the link also works
on GitHub and in any markdown editor. A Kind can declare which labels its documents use, such as
`depends on` for a Task, and `superbee status` reports links that do not match.

## View

A View is a self-contained HTML page stored in the bundle: a dashboard, a timeline, a filtered task
list, or a reading view of one dense document. People usually ask their agent to write one.

A View has two parts: a registry entry, a `type: View` document under `views-registry/`, and the
page itself under `views/`.

```markdown
---
type: View
title: About this bundle
entry: views/about.html
access: none
---
```

`superbee ui` serves the bundle on a local, loopback-only address and runs each View in a sandboxed
frame. The `access` field decides what the page may do:

| `access` | What the View can do |
| --- | --- |
| `none` | Show its own content; no bundle data |
| `bundle-read` | Read the bundle, with live updates when documents change |
| `bundle-propose` | Read, and propose a change that you confirm before it is written |

`superbee view list` lists a bundle's Views and `superbee view open <viewId>` opens one. Views are
bundle content, so a shared git board carries them to teammates like any other document. The
[View protocol](VIEW-PROTOCOL.md) is the full reference for View authors.

## Recipe

A recipe is a folder of definitions that adds a capability to a bundle: Kinds, and optionally
reference documents and Views. Applying a recipe copies its definitions into the bundle, which owns
them from then on. Applying it again changes nothing.

Four recipes are built in:

```sh
superbee recipes
```

| Recipe | Adds |
| --- | --- |
| `context-notes` | The Context Note Kind, for notes agents leave for the next session |
| `work-tracking` | The Task Kind |
| `roadmap` | The Roadmap and Roadmap Item Kinds |
| `site` | The Site Kind and an authoring reference, for describing a content site |

`superbee init --recipe <name>` applies one when the bundle is created; `superbee recipe add
<name-or-path>` applies one to an existing bundle. Recipes published by the community live in the
[Superbee Plugins catalog](https://github.com/Holaxis-ai/superbee-plugins#recipe-index). See
[Recipes](recipes.md) for evolving installed recipes and preparing sets of recipes.

## Operations and doors

An operation is one named thing a caller can ask of a bundle, such as `documents.read.v1` or
`links.add.v1`. Each operation is defined once, with its input and answer schemas and its refusal
codes, in `@superbee/operations`.

A door is a way in: the CLI, an MCP server, the View bridge inside `superbee ui`, or a hosted
service. Every door calls the same operations, so a document reads the same whichever door you
use. A door decides who is calling and what they may touch; the operations never do.

You can call operations directly through the CLI door:

```sh
superbee op list
superbee op run documents.read.v1 --input '{"documentId":"notes/parser-design"}'
```

```yaml
ok: true
operationId: documents.read.v1
data:
  document:
    id: notes/parser-design
    frontmatter:
      type: Note
      title: Parser design
      # ...
    body: "We parse frontmatter first, then the body. Tables are out of scope for v1.\n"
  version: "sha256:10f9ce647c83aa2685f07c5e723b4790af9740b883e46d67e91f98cd53f0515f"
```

Most people never need this: the ordinary commands (`doc read`, `list`, `link add`) are the usual
way in. [Operations](architecture/operations.md) describes the layers for contributors.

## Local, shared and hosted

A bundle starts local. Nothing leaves your machine until you choose to share it, and reading and
writing work offline.

- **Local.** `superbee init` creates a bundle in a folder. Only you use it.
- **Shared through git.** `superbee sync --establish` publishes the bundle on a separate `board`
  branch of your project's existing git repository. Teammates run `superbee sync` to join it and to
  exchange changes. The board never merges into your code branch. See
  [Sharing a bundle with git](sharing-and-sync.md).
- **Hosted.** Hosted Superbee is an optional service. The commands in the CLI's Hosted group
  (`login`, `checkout`, `publish --to hosted`, `export` and others) work with it; you do not need it
  for anything else on this page.

## How Superbee relates to OKF

The [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format) (OKF)
is an open specification for knowledge stored as markdown files with YAML frontmatter. A Superbee bundle is an OKF bundle: any tool that reads OKF can read it.

Superbee writes new bundles as OKF 0.3. It reads and writes bundles that declare 0.1, 0.2 or 0.3,
and keeps each existing bundle at its declared edition; it does not migrate bundles. A bundle with
no declared edition is read as 0.1. An unquoted `okf_version: 0.2` is read as 0.2. A bundle that
declares an edition Superbee does not know can still be read, but Superbee will not write to it. To create a bundle for an older reader, pass
`superbee init --okf-version 0.2` (or `0.1`).

Superbee adds a few things on top of OKF, all stored as ordinary OKF content:

- Kinds, declared as `type: Convention` documents;
- Views, declared as `type: View` documents with their HTML pages;
- frontmatter fields prefixed `superbee_`, such as `superbee_updated_by`, which other OKF tools
  keep as unknown fields.
