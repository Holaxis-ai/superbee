# Recipes

A recipe is a folder of definitions that adds a capability to a bundle. [Concepts](concepts.md#recipe)
introduces them; this page is the reference.

## What a recipe holds

A recipe installs capability as text. It seeds Kinds (as `type: Convention` documents) and may
carry explicitly declared static reference documents and self-contained Views; after that, the
bundle owns them. Applying a recipe is idempotent. A `definitions-only` package rejects instance
data and undeclared files.

Four recipes are built in: `context-notes`, `work-tracking`, `roadmap` and `site`. List them, with
what each declares and the exact commands to apply it, with:

```sh
superbee recipes
```

Find more recipes in the
[Superbee Plugins catalog](https://github.com/Holaxis-ai/superbee-plugins#recipe-index).

## Applying and evolving

| Command | What it does |
| --- | --- |
| `superbee init --recipe <name-or-path>` | Applies a recipe when the bundle is created (default: `context-notes`; `none` for a bare bundle) |
| `superbee recipe add <name-or-path>` | Applies a built-in recipe, or one from a local folder, to an existing bundle |
| `superbee recipe add <id> --index <path-or-https-url>` | Applies a recipe listed in a published recipe index, checked against the digests the index pins |
| `superbee recipe evolve <name-or-path>` | Plans, then applies, additive changes from a newer version of an installed recipe |
| `superbee recipe validate <path>` | Checks a local recipe without installing it |
| `superbee recipe install <catalog-id>` | In a hosted checkout, previews, then applies, a recipe from the host's catalog |

A recipe folder is a `recipe.md` manifest (`type: Recipe`) plus one or more `conventions/*.md`
documents. `superbee recipe --help` is the full reference. A Kind a recipe installed carries an `x_recipe`
stamp naming the recipe and a digest of what it wrote, which is how `recipe evolve` tells a local
edit from an upstream change.

## Prepare a cookbook with explicit Kind bindings

`superbee recipe qualify ./qualification.json --dir ./existing-bundle`
prepares a complete, finite selection of local recipes without changing their sources or installing
anything. `--dir` is needed only for bindings to an already declared Kind. For example:

```json
{
  "schema": "recipe-qualification/v1",
  "recipes": [
    {"key": "base", "source": "./base", "preserve": true},
    {
      "key": "decisions", "source": "./decisions",
      "namespace": "github.com/123/decisions",
      "bindings": {
        "Asset": {"recipe": "base", "kind": "Asset"},
        "Task": {"existing": "Task"}
      },
      "paths": {"Decision": "decisions/"}
    }
  ]
}
```

These coordinates are synthetic examples, not a first-party publisher identity. Namespaces accept
canonical lowercase `github.com/<positive-decimal-id>/<slug>` or
`github.com/<owner>/<repository>/<slug>`, at most 220 UTF-8 bytes. Slugs are alphanumeric words
separated by single hyphens. Readable coordinates require an explicit continuity decision after
renames or transfers. Numeric coordinates are less coupled to names but harder to read. Neither
form authenticates ownership. Qualified source Kind names use ASCII alphanumeric words separated
by single spaces, underscores or hyphens; full selectors are bounded at 256 UTF-8 bytes.

Every external `links` or `expects_inbound` target requires one explicit binding, including an
intentionally retained bare `Task`. Selected recipes can refer to each other cyclically: all
identities are allocated before binding. Missing, unused, ambiguous or conflicting bindings refuse
the entire preparation. `{existing: ...}` checks an exact declared Kind and records the observed
definition/version as a prerequisite; it does not bind to ungoverned records or lock later edits.

The command emits one complete JSON document with schema `recipe-qualification-output/v1`,
`receipt` and `files: [{path, bytes}]`. File paths describe one ordinary recipe folder per key;
`bytes` is its exact UTF-8 text. The receipt records mappings, digests, prerequisites and ordinary
install/evolve commands. No files or directories are created. Materialize the entries separately
under a chosen external root, then run those commands from that root. `--out` is refused;
`--json` is optional because successful output is always JSON. Qualified ownership is
`ns-<SHA256 of exact namespace>` and does not depend on release or schema. Definition paths are
stable and namespace-owned. Record paths remain human-authored or explicitly overridden; shared
record prefixes are reported and ordinary create-only ID collisions still apply. `preserve:true`
retains authored identities and placement, while explicitly mapped external relationships may
change; existing evolution rules can refuse that retargeting.

The complete input set is bounded to 32 selections, 512 files, 2 MiB per file and 8 MiB total;
generated recipe files have the same bounds, the serialized output document is bounded to 16 MiB,
and configuration is bounded to 256 KiB. Preparation supports Conventions and declared static
References. Views, Connectors, undeclared assets, symlinked source entries and unsupported link
constructs refuse before output. Supported inline Markdown links in document bodies relocate using
the ordinary resolver, including nested paths and fragments. Unsupported HTML and reference-link
syntax is conservatively rejected with a body-relative line number (excluding frontmatter). Prose,
fenced examples, query strings and Markdown strings in frontmatter remain unchanged and
author-owned. OKF field rules and logical progress-status materialization still apply; qualifying a
Kind does not make reserved field conflicts valid.

Keep one canonical source/configuration, regenerate the complete JSON artifact for each release,
and review generated differences. Publish only the expanded artifacts under their actual source
and file digests. Index generation and publication are separate, explicit work. Namespace changes
create new identities; preparation does not adopt or migrate existing records. Optional-field
evolution uses the ordinary plan/apply workflow and preserves instance bytes; incompatible changes
require a separate migration decision.

Qualification reads sources and the explicitly selected registry without materializing output. It
emits a success artifact only after complete validation and serialization. External
materialization has its own filesystem and overwrite responsibilities; qualification does not
perform or authorize that step. Installing several materialized recipes remains per-artifact and
can partially complete. Titles are display labels: use exact `governs` selectors from `kinds`. Bare
selectors never expand to similarly titled qualified Kinds, and an existing bare Kind remains valid.

The full recipe and reference workflow is local. Hosted recipe admission currently accepts Kind
definitions only; a recipe carrying reference documents is not claimed installable there.

## Further reading

- [Core recipe validation API](../packages/core/RECIPES.md), for parsing recipes in process
- [Author an integration](../examples/references/author-an-integration.md)
- [A personal task system recipe](../examples/recipes/personal-task-system/recipe.md), a worked
  example with Kinds and a View
