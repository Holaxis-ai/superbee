# Examples

| Folder | What it shows | How to try it |
| --- | --- | --- |
| [`sample-bundle/`](sample-bundle/) | A small OKF bundle written by hand, in the OKF 0.1 edition, with relative links and an index per folder | `superbee status --dir examples/sample-bundle` |
| [`recipes/personal-task-system/`](recipes/personal-task-system/) | A recipe with Project and Task Kinds, a View, and its authoring reference | `superbee init --create-only --recipe ./examples/recipes/personal-task-system --dir /tmp/tasks-demo` |
| [`views/`](views/) | Three Views (an activity feed, a roadmap and a content page) on a scratch bundle | After `npm run build` in a clone: `bash examples/views/demo.sh`, then run the `ui` command it prints |
| [Public site](public-site/README.md) | Build a static site from selected pages with optional WebMCP tools and a downloadable Skill | Copy the folder, then run `npm ci --ignore-scripts` and `npm run build` inside the copy |
| [Local snapshot](integrations/local-snapshot/README.md) | Create and refresh two documents from JSON, then inspect a conflict | Use a copy of the example folder |
| [`integrations/rest-json-authoring/`](integrations/rest-json-authoring/) | Authoring an integration recipe that maps a REST JSON source onto a Kind | Its [README](integrations/rest-json-authoring/README.md) |
| [`references/`](references/) | Guides the CLI's Agent Skill ships to agents: modeling and delivery, authoring an integration, hosted checkouts | Read them as markdown |

Unless a row specifies another folder, run commands from the repository root. [Concepts](../docs/concepts.md) explains bundles, Kinds,
recipes and Views.
