import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The edition comparison corpus, generated from the fixed inputs below.
 *
 * Every bundle holds the same documents; only the root differs. One document set read under each
 * edition rule shows what each edition does with it, and the same operation list runs against
 * every bundle (see EDITION_OPERATIONS). All dates are fixed and sit before the pinned clock
 * (EDITION_CLOCK_START), so freshness and trust verdicts never depend on when the test runs.
 */

/** Each case the engine tells apart when it reads the root. `root: null` writes no index.md. */
export const EDITION_BUNDLES: readonly { readonly name: string; readonly root: string | null }[] = [
  { name: "okf-0.1", root: "---\nokf_version: '0.1'\n---\n# Sample bundle\n" },
  { name: "okf-0.2", root: "---\nokf_version: '0.2'\n---\n# Sample bundle\n" },
  { name: "okf-0.3", root: "---\nokf_version: '0.3'\n---\n# Sample bundle\n" },
  { name: "root-without-version", root: "---\ntitle: Sample bundle\n---\n# Sample bundle\n" },
  { name: "unquoted-0.2", root: "---\nokf_version: 0.2\n---\n# Sample bundle\n" },
  { name: "padded-0.2", root: "---\nokf_version: ' 0.2'\n---\n# Sample bundle\n" },
  { name: "unknown-0.4-quoted", root: "---\nokf_version: '0.4'\n---\n# Sample bundle\n" },
  { name: "unknown-0.4-unquoted", root: "---\nokf_version: 0.4\n---\n# Sample bundle\n" },
  { name: "malformed-root", root: "---\nokf_version: [unclosed\n---\n# Sample bundle\n" },
  { name: "no-root", root: null },
];

/** Every corpus file's modification time: local history reports it as the revision time. */
export const EDITION_CORPUS_MTIME = new Date(Date.UTC(2026, 0, 20, 9, 0, 0));
/** The first operation runs at this instant; each later one a minute after the one before. */
export const EDITION_CLOCK_START = Date.UTC(2026, 5, 1, 12, 0, 0);
export const EDITION_ACTOR = "process:edition-harness";

const fm = (lines: string, body: string): string => `---\n${lines.trim()}\n---\n${body}`;

/** Documents shared by every bundle, keyed by path. Grouped by the differences they exercise. */
export const EDITION_DOCUMENTS: Readonly<Record<string, string>> = {
  // Kinds, declared with each workflow field (D1), with and without a freshness horizon (D14).
  "conventions/field-note.md": fm(`
type: Convention
title: Field Note
governs: Field Note
description: A dated observation that goes stale after a day.
path: notes/
fields:
  required:
    - title
  optional:
    - timestamp
freshness_horizon: 24h
`, "# Field Note\n\nA dated observation.\n"),
  "conventions/legacy-task.md": fm(`
type: Convention
title: Legacy Task
governs: Legacy Task
description: Work tracked with the first edition's workflow field.
path: legacy-tasks/
fields:
  required:
    - title
    - status
  values:
    status:
      - todo
      - doing
      - done
  terminal:
    status:
      - done
`, "# Legacy Task\n\nWorkflow state lives in status.\n"),
  "conventions/work-item.md": fm(`
type: Convention
title: Work Item
governs: Work Item
description: Work tracked with the later editions' workflow field.
path: work-items/
links:
  depends on: Work Item
fields:
  required:
    - title
    - superbee_progress_status
  optional:
    - priority
  values:
    superbee_progress_status:
      - todo
      - in_progress
      - done
  terminal:
    superbee_progress_status:
      - done
`, "# Work Item\n\nWorkflow state lives in superbee_progress_status.\n"),

  // A Kind that requires the first edition's attribution field on every edition (D2).
  "conventions/signed-record.md": fm(`
type: Convention
title: Signed Record
governs: Signed Record
description: A record that must name who wrote it last.
path: signed/
fields:
  required:
    - title
    - actor
`, "# Signed Record\n\nCarries actor on every edition.\n"),

  // Clocks in each accepted and refused form (D3, D5, D6, D7), all older than the Kind's horizon.
  "notes/generated-zulu.md": fm(`
type: Field Note
title: Generated at, UTC
generated:
  by: 'process:sample-importer'
  at: '2026-01-15T10:00:00Z'
superbee_updated_by: 'process:sample-importer'
`, "Clock with a zone.\n"),
  "notes/generated-offset.md": fm(`
type: Field Note
title: Generated at, with offset
generated:
  by: 'process:sample-importer'
  at: '2026-01-15T10:00:00+02:00'
`, "Clock with an offset.\n"),
  "notes/generated-date-only.md": fm(`
type: Field Note
title: Generated at, date only
generated:
  by: 'process:sample-importer'
  at: '2026-01-15'
`, "Clock that is a date.\n"),
  "notes/generated-no-zone.md": fm(`
type: Field Note
title: Generated at, no zone
generated:
  by: 'process:sample-importer'
  at: '2026-01-15T10:00:00'
`, "Clock without a zone.\n"),
  "notes/generated-invalid.md": fm(`
type: Field Note
title: Generated at, not a time
generated:
  by: 'process:sample-importer'
  at: yesterday
`, "Clock that does not parse.\n"),
  "notes/generated-yaml-native.md": fm(`
type: Field Note
title: Generated at, YAML timestamp
generated:
  by: 'process:sample-importer'
  at: 2026-01-15T10:00:00Z
`, "Clock written as a YAML timestamp.\n"),
  "notes/legacy-timestamp.md": fm(`
type: Field Note
title: Legacy timestamp
actor: Sample Writer
timestamp: '2026-01-10T08:00:00Z'
`, "First-edition attribution and clock.\n"),
  "notes/legacy-timestamp-native.md": fm(`
type: Field Note
title: Legacy timestamp, YAML native
timestamp: 2026-01-10 08:00:00
`, "First-edition clock written as a YAML timestamp.\n"),
  "notes/recent.md": fm(`
type: Field Note
title: Recent note
generated:
  by: 'process:sample-importer'
  at: '2026-06-01T06:00:00Z'
timestamp: '2026-06-01T06:00:00Z'
`, "Written six hours before the clock starts.\n"),

  // Empty values (D8) and actor grammars (D9).
  "docs/empty-values.md": fm(`
type: Reference
title: Empty values
description: ''
tags: []
stale_after: null
sources: []
`, "Empty standard fields.\n"),
  "docs/actor-human.md": fm(`
type: Reference
title: Written by a person
generated:
  by: 'human:sample-person'
superbee_updated_by: 'human:sample-person'
`, "Person actor.\n"),
  "docs/actor-team.md": fm(`
type: Reference
title: Written under another scheme
generated:
  by: 'team:sample-team'
superbee_updated_by: 'team:sample-team'
`, "Scheme actor.\n"),
  "docs/actor-producer.md": fm(`
type: Reference
title: Written by a tool
generated:
  by: sample-tool/1.0
superbee_updated_by: sample-tool/1.0
`, "Producer actor.\n"),
  "docs/actor-free-form.md": fm(`
type: Reference
title: Written by a free-form name
generated:
  by: Sample Writer
superbee_updated_by: Sample Writer
`, "Free-form actor.\n"),

  // Sources and citations (D10).
  "docs/sources-list.md": fm(`
type: Reference
title: Sources as a list
sources:
  - resource: 'https://example.com/a'
    title: Source A
`, "Cites a list.\n"),
  "docs/sources-bare.md": fm(`
type: Reference
title: Sources as one mapping
sources:
  resource: 'https://example.com/b'
  title: Source B
`, "Cites one bare mapping.\n"),
  "docs/sources-author.md": fm(`
type: Reference
title: Sources with authors
sources:
  - resource: 'https://example.com/c'
    author: 'human:sample-author'
  - resource: 'https://example.com/d'
    author: Sample Author
`, "Cites with authors in two grammars.\n"),

  // Freshness deadlines and windows (D11, D14).
  "docs/deadline-past.md": fm(`
type: Reference
title: Deadline passed
stale_after: '2026-03-01T00:00:00Z'
`, "Past deadline.\n"),
  "docs/deadline-date-only.md": fm(`
type: Reference
title: Deadline as a date
stale_after: '2026-03-01'
`, "Date-only deadline.\n"),
  "docs/deadline-future.md": fm(`
type: Reference
title: Deadline ahead
stale_after: '2027-01-01T00:00:00Z'
`, "Future deadline.\n"),
  "docs/deadline-invalid.md": fm(`
type: Reference
title: Deadline not a time
stale_after: soon
`, "Unparseable deadline.\n"),
  "docs/usage-window.md": fm(`
type: Reference
title: Usage window
usage_window:
  from: '2026-01-01'
  until: '2026-12-31'
`, "Has a usage window.\n"),

  // Trust and verification (D12, D13).
  "docs/verified-current.md": fm(`
type: Reference
title: Verified after it was written
generated:
  by: 'process:sample-importer'
  at: '2026-02-01T00:00:00Z'
verified:
  - by: 'human:sample-reviewer'
    at: '2026-03-01T00:00:00Z'
`, "Reviewed after the last change.\n"),
  "docs/verified-stale.md": fm(`
type: Reference
title: Verified before it was written
generated:
  by: 'process:sample-importer'
  at: '2026-04-01T00:00:00Z'
verified:
  - by: 'human:sample-reviewer'
    at: '2026-03-01T00:00:00Z'
`, "Reviewed before the last change.\n"),
  "docs/verified-machine.md": fm(`
type: Reference
title: Verified by a process
generated:
  by: 'process:sample-importer'
  at: '2026-02-01T00:00:00Z'
verified:
  by: 'process:sample-checker'
  at: '2026-03-01T00:00:00Z'
`, "Checked by a process, written as one mapping.\n"),

  // Links in each form, path fields and the graph (D15, D16).
  "docs/links.md": fm(`
type: Reference
title: Links in each form
resource: docs/target.md
tags: 'alpha, beta'
`, `Inline: [target](target.md).

Reference style: [the target][ref].

Angle brackets: [target again](<target.md>).

Bundle-absolute: [root target](/docs/target.md).

To an untyped document: [untyped](untyped.md).

To a missing document: [missing](missing.md).

External: [example](https://example.com/page).

[ref]: target.md
`),
  "docs/target.md": fm(`
type: Reference
title: Link target
status: stable
`, "The target of every link. *Emphasis* stays.\n"),
  // Path fields that resolve on 0.3: a relative source and a bundle-absolute computation (D16).
  "docs/path-fields.md": fm(`
type: Reference
title: Path fields
sources:
  - resource: target.md
computation: /docs/target.md
`, "Points at the target through path fields only.\n"),
  "docs/untyped.md": fm(`
title: Untyped document
`, "No type, so not a concept on every edition.\n"),

  // Workflow instances in each form (D1).
  "legacy-tasks/first.md": fm(`
type: Legacy Task
title: First legacy task
status: todo
`, "Open.\n"),
  "legacy-tasks/second.md": fm(`
type: Legacy Task
title: Second legacy task
status: done
`, "Closed.\n"),
  "work-items/first.md": fm(`
type: Work Item
title: First work item
superbee_progress_status: todo
`, "Open.\n"),
  "work-items/second.md": fm(`
type: Work Item
title: Second work item
superbee_progress_status: in_progress
`, "Depends on [first](first.md).\n"),

  // Documents malformed in ways reads tolerate.
  "docs/no-frontmatter.md": "# No frontmatter\n\nPlain Markdown.\n",
  "docs/broken-yaml.md": "---\ntitle: [unclosed\n---\nBroken frontmatter.\n",
  "docs/numeric-title.md": fm(`
type: Reference
title: 42
`, "A title that YAML reads as a number.\n"),
  "log.md": fm(`
type: Log
title: Bundle log
`, "- 2026-01-01: started.\n"),
  // A blob that is not a document.
  "assets/sample.txt": "Sample bytes.\n",
};

/** Inputs that operations read from files (never inside a bundle). */
export const EDITION_INPUTS: Readonly<Record<string, string>> = {
  "meaningful.md": "The target of every link. *Emphasis* stays.\n\nA new paragraph.\n",
  // Same Markdown meaning as meaningful.md: only the emphasis marker changes (D4).
  "formatting-only.md": "The target of every link. _Emphasis_ stays.\n\nA new paragraph.\n",
  "promoted.txt": "Promoted bytes.\n",
  "source.yaml": "resource: 'https://example.com/e'\ntitle: Source E\n",
};

/**
 * The fixed operation list, run in order against one fresh copy of each bundle. Tokens resolved
 * at run time: `{{inputs}}` is the inputs folder, `{{version:<path>}}` the current version of a
 * bundle file (sha256 of its bytes; a zero version when absent), `{{bundle}}` the bundle folder.
 * `--dir <bundle>` is appended to each row unless the row names its own (`ownDir`).
 */
export const EDITION_OPERATIONS: readonly { readonly id: string; readonly argv: readonly string[]; readonly ownDir?: true }[] = [
  // Reads, on the untouched corpus.
  { id: "read-links", argv: ["doc", "read", "docs/links"] },
  { id: "read-legacy-native-timestamp", argv: ["doc", "read", "notes/legacy-timestamp-native"] },
  { id: "read-broken-yaml", argv: ["doc", "read", "docs/broken-yaml"] },
  { id: "read-untyped", argv: ["doc", "read", "docs/untyped"] },
  { id: "read-missing", argv: ["doc", "read", "docs/missing"] },
  { id: "read-field", argv: ["doc", "read", "docs/verified-current", "--field", "verified"] },
  { id: "list", argv: ["list", "--limit", "100"] },
  { id: "list-work-items", argv: ["list", "--type", "Work Item"] },
  { id: "list-legacy-tasks-open", argv: ["list", "--type", "Legacy Task", "--open"] },
  { id: "search", argv: ["search", "target"] },
  { id: "status", argv: ["status"] },
  { id: "status-json", argv: ["status", "--json", "--limit", "100"] },
  { id: "kinds", argv: ["kinds"] },
  { id: "kinds-coverage", argv: ["kinds", "--coverage"] },
  { id: "link-show-links", argv: ["link", "show", "docs/links"] },
  { id: "link-show-target", argv: ["link", "show", "docs/target"] },
  { id: "link-list", argv: ["link", "list"] },
  { id: "deps-list", argv: ["deps", "list"] },
  { id: "history", argv: ["doc", "history", "docs/target"] },
  { id: "view-list", argv: ["view", "list"] },
  { id: "blobs", argv: ["blobs"] },
  { id: "recipes", argv: ["recipes"] },
  { id: "op-model", argv: ["op", "run", "bundles.model.v1"] },
  { id: "op-inspect", argv: ["op", "run", "bundles.inspect.v1"] },
  { id: "op-graph", argv: ["op", "run", "bundles.graph.v1"] },
  { id: "op-read", argv: ["op", "run", "documents.read.v1", "--input", '{"documentId":"docs/verified-stale"}'] },
  { id: "op-query", argv: ["op", "run", "documents.query.v1", "--input", '{"type":"Field Note"}'] },
  { id: "op-search", argv: ["op", "run", "documents.search.v1", "--input", '{"query":"target"}'] },
  { id: "op-relationships", argv: ["op", "run", "documents.relationships.v1", "--input", '{"documentId":"docs/links"}'] },
  { id: "op-edges", argv: ["op", "run", "documents.edges.v1"] },
  { id: "op-history", argv: ["op", "run", "documents.history.v1", "--input", '{"documentId":"docs/target"}'] },
  { id: "op-views", argv: ["op", "run", "views.list.v1"] },
  // The contract refuses a bundle holding a malformed document; remove it and read the graph again.
  { id: "delete-malformed", argv: ["delete", "--doc-key", "docs/broken-yaml.md", "--expected-version", "{{version:docs/broken-yaml.md}}"] },
  { id: "op-graph-clean", argv: ["op", "run", "bundles.graph.v1"] },
  { id: "op-relationships-clean", argv: ["op", "run", "documents.relationships.v1", "--input", '{"documentId":"docs/links"}'] },
  { id: "op-relationships-path-fields", argv: ["op", "run", "documents.relationships.v1", "--input", '{"documentId":"docs/path-fields"}'] },
  { id: "link-show-path-fields", argv: ["link", "show", "docs/path-fields"] },

  // Writes through the commands.
  { id: "write-new", argv: ["doc", "write", "docs/new-note", "--type", "Reference", "--title", "New note", "--body", "Links to [target](target.md).\n"] },
  { id: "write-existing", argv: ["doc", "write", "docs/target", "--type", "Reference", "--title", "Replaced target", "--body", "Replaced.\n"] },
  { id: "update-body-meaningful", argv: ["doc", "update", "docs/target", "--body-file", "{{inputs}}/meaningful.md"] },
  { id: "update-body-formatting-only", argv: ["doc", "update", "docs/target", "--body-file", "{{inputs}}/formatting-only.md"] },
  { id: "update-title-legacy", argv: ["doc", "update", "notes/legacy-timestamp", "--title", "Legacy timestamp, renamed"] },
  { id: "update-unchanged", argv: ["doc", "update", "notes/legacy-timestamp", "--title", "Legacy timestamp, renamed"] },
  { id: "update-title-generated", argv: ["doc", "update", "notes/generated-zulu", "--title", "Generated at, renamed"] },
  { id: "update-version-conflict", argv: ["doc", "update", "docs/target", "--title", "Conflict", "--expected-version", "sha256:0000000000000000000000000000000000000000000000000000000000000000"] },
  { id: "update-missing", argv: ["doc", "update", "docs/missing", "--title", "Missing"] },
  { id: "update-free-form-actor", argv: ["doc", "update", "docs/actor-free-form", "--title", "Free-form, renamed"] },
  { id: "field-set-stale-after", argv: ["doc", "field", "set", "docs/target", "stale_after", "2026-09-01T00:00:00Z"] },
  { id: "field-set-stale-after-date", argv: ["doc", "field", "set", "docs/deadline-future", "stale_after", "2027-02-01"] },
  { id: "field-set-lifecycle-status", argv: ["doc", "field", "set", "docs/target", "status", "deprecated"] },
  { id: "field-add-tag", argv: ["doc", "field", "add", "docs/target", "tags", "gamma"] },
  { id: "field-add-source", argv: ["doc", "field", "add", "docs/target", "sources", "--from-file", "{{inputs}}/source.yaml"] },
  { id: "verify-stale", argv: ["doc", "verify", "docs/verified-stale", "--actor", "human:sample-reviewer"] },
  { id: "verify-scheme-actor", argv: ["doc", "verify", "docs/target", "--actor", "team:sample-team"] },
  { id: "verify-free-form-actor", argv: ["doc", "verify", "docs/target", "--actor", "Sample Reviewer"] },
  { id: "link-add", argv: ["link", "add", "docs/new-note", "docs/untyped", "--text", "see also"] },
  { id: "new-work-item", argv: ["new", "Work Item", "work-items/third", "--title", "Third work item", "--superbee_progress_status", "todo", "--link", "depends on=work-items/first"] },
  { id: "new-work-item-invalid", argv: ["new", "Work Item", "work-items/invalid", "--title", "Invalid", "--superbee_progress_status", "unknown"] },
  { id: "new-legacy-task", argv: ["new", "Legacy Task", "legacy-tasks/third", "--title", "Third legacy task", "--status", "todo"] },
  { id: "new-signed-record", argv: ["new", "Signed Record", "signed/first", "--title", "First signed record"] },
  { id: "new-field-note", argv: ["new", "Field Note", "notes/new", "--title", "New field note"] },
  { id: "update-work-item-status", argv: ["doc", "update", "work-items/first", "--superbee_progress_status", "done"] },
  { id: "update-legacy-task-status", argv: ["doc", "update", "legacy-tasks/first", "--status", "done"] },
  { id: "kind-field-add", argv: ["kind", "field", "Work Item", "add", "estimate"] },
  { id: "kind-field-values", argv: ["kind", "field", "Legacy Task", "add", "status", "--values", "todo,doing,done,dropped"] },
  { id: "deps-add", argv: ["deps", "add", "shared", "--bundle-id", "sample-shared-bundle"] },
  { id: "promote-blob", argv: ["promote", "{{inputs}}/promoted.txt", "--doc-key", "assets/promoted.txt"] },
  { id: "delete", argv: ["doc", "delete", "docs/new-note"] },
  { id: "delete-missing", argv: ["doc", "delete", "docs/new-note"] },

  // Writes through the operations door.
  { id: "op-create", argv: ["op", "run", "documents.create.v1", "--input", '{"documentId":"docs/op-created","expectAbsent":true,"frontmatter":{"type":"Reference","title":"Created by operation"},"body":"See [links](links.md).\\n"}'] },
  { id: "op-create-existing", argv: ["op", "run", "documents.create.v1", "--input", '{"documentId":"docs/op-created","expectAbsent":true,"frontmatter":{"type":"Reference","title":"Again"},"body":"Again.\\n"}'] },
  { id: "op-update", argv: ["op", "run", "documents.update.v1", "--input", '{"documentId":"docs/op-created","setFields":{"title":"Updated by operation"}}'] },
  { id: "op-update-invalid", argv: ["op", "run", "documents.update.v1", "--input", '{"documentId":"docs/op-created","setFields":{"stale_after":"later"}}'] },
  { id: "op-verify", argv: ["op", "run", "documents.verify.v1", "--input", '{"documentId":"docs/op-created"}'] },
  { id: "op-link-add", argv: ["op", "run", "links.add.v1", "--input", '{"documentId":"docs/op-created","to":"docs/target","text":"cites"}'] },
  { id: "op-replace", argv: ["op", "run", "documents.replace.v1", "--input", '{"documentId":"docs/op-created","expectedVersion":"{{version:docs/op-created.md}}","frontmatter":{"type":"Reference","title":"Replaced by operation"},"body":"Replaced. See [links](links.md); cites [target](target.md).\\n"}'] },
  { id: "op-replace-conflict", argv: ["op", "run", "documents.replace.v1", "--input", '{"documentId":"docs/op-created","expectedVersion":"sha256:0000000000000000000000000000000000000000000000000000000000000000","frontmatter":{"type":"Reference","title":"Conflict"},"body":"Conflict.\\n"}'] },
  { id: "op-kind-field", argv: ["op", "run", "kinds.change-field.v1", "--input", '{"kind":"Work Item","field":"owner","action":"add"}'] },
  { id: "op-delete", argv: ["op", "run", "documents.delete.v1", "--input", '{"documentId":"docs/op-created","expectedVersion":"{{version:docs/op-created.md}}"}'] },
  { id: "op-delete-missing", argv: ["op", "run", "documents.delete.v1", "--input", '{"documentId":"docs/op-created","expectedVersion":"{{version:docs/op-created.md}}"}'] },

  // Recipes and index generation.
  { id: "recipe-add-builtin", argv: ["recipe", "add", "context-notes"] },
  { id: "new-context-note", argv: ["new", "Context Note", "context-notes/first", "--title", "First context note"] },
  { id: "recipe-add-workflow", argv: ["recipe", "add", "work-tracking"] },
  { id: "recipe-evolve-preview", argv: ["recipe", "evolve", "work-tracking"] },
  { id: "recipe-retirement-scan", argv: ["recipe", "evolve", "work-tracking", "--retirement-scan"] },
  { id: "op-recipe-preview-install", argv: ["op", "run", "recipes.preview-install.v1", "--input", '{"recipe":"work-tracking"}'] },
  { id: "new-recipe-task", argv: ["new", "Task", "tasks/first", "--title", "First recipe task", "--progress_status", "todo"] },
  { id: "index-check", argv: ["index", "generate", "--check"] },
  { id: "index-generate", argv: ["index", "generate"] },
  { id: "index-generate-force", argv: ["index", "generate", "--force"] },

  // Reads again, over everything the writes left.
  { id: "final-status", argv: ["status", "--json", "--limit", "100"] },
  { id: "final-list", argv: ["list", "--limit", "100"] },
  { id: "final-link-list", argv: ["link", "list"] },
  { id: "final-history", argv: ["doc", "history", "docs/target"] },
  // Last, because it adds a nested bundle: the edition a new bundle gets by default (D22).
  { id: "init-default-edition", argv: ["init", "--dir", "{{bundle}}/fresh-bundle"], ownDir: true },
];

/** Write every bundle of the corpus, and the inputs folder, under `root`. */
export function writeEditionCorpus(root: string): void {
  const write = (file: string, text: string): void => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    utimesSync(file, EDITION_CORPUS_MTIME, EDITION_CORPUS_MTIME);
  };
  for (const [name, text] of Object.entries(EDITION_INPUTS)) write(path.join(root, "inputs", name), text);
  for (const bundle of EDITION_BUNDLES) {
    const dir = path.join(root, "bundles", bundle.name);
    mkdirSync(dir, { recursive: true });
    if (bundle.root !== null) write(path.join(dir, "index.md"), bundle.root);
    for (const [file, text] of Object.entries(EDITION_DOCUMENTS)) write(path.join(dir, file), text);
  }
}
