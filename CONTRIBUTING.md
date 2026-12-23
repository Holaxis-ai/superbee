# Contributing to Superbee

Thank you for helping. This page is everything you need to report a problem or send a change. You
do not need any private access, account or token.

## What is welcome

- **Bug reports**: something behaves differently from its `--help` text or the documentation.
- **Documentation fixes**: anything unclear, wrong or missing, including in `--help` output.
- **Small fixes** with a test that fails before the change and passes after it.
- **Feature ideas**: open an issue first, so we can agree on the shape before you write code.
- **Recipes and integrations** usually belong in the
  [Superbee Plugins](https://github.com/Holaxis-ai/superbee-plugins) repository rather than here.

Security problems go through a private advisory, never a public issue: see
[SECURITY.md](SECURITY.md).

## Set up

You need git and a supported Node.js 22, 24, or 26 release (22.14.0 minimum). Build and test on
macOS, Linux or WSL2.

```sh
git clone https://github.com/Holaxis-ai/superbee.git
cd superbee
npm ci             # installs from the public npm registry; about 55 seconds
npm run build      # builds every package; about 25 seconds
npm run typecheck  # about 65 seconds
```

After a build, `./superbee` runs the CLI you just built:

```sh
./superbee --help
./superbee init --create-only --recipe work-tracking --dir /tmp/superbee-try
```

## Test

Run the tests for the package you changed. Each workspace has its own suite:

```sh
npm test -w @superbee/operations   # about 40 seconds
npm test -w @superbee/core
npm test -w @superbee/cli          # the largest suite
npm run test:scripts               # repository and packaging checks; about 4 minutes
```

`npm test` runs every workspace and takes about 16 minutes. Times were measured from a clean
clone on a recent laptop; yours will differ. A handful of tests depend on the host (for example, a temporary folder
under `/private/tmp` on macOS, or a browser environment) and may fail locally while passing in CI.
If a failure looks unrelated to your change, say so in the pull request and CI will settle it.

## Make a change

1. Fork the repository and branch from `main`.
2. Keep the pull request to one change. Put a test beside any behavior change, in the package that
   owns it (`packages/<name>/test/`).
3. If the change affects what a user sees, update the documentation or `--help` text in the same
   pull request.
4. Use US English and plain words in documentation and messages.
5. Run the build, typecheck and the tests for the package you changed.

## Open an issue or pull request

- **Issues**: use the bug or feature template. For a bug, include `superbee version` output, your
  operating system and Node.js version, the exact commands, and what you expected.
- **Pull requests**: the template asks what changed, why, and how you tested it. Fork PRs run the full
  suite with Linux Node 22 and 26, macOS and Windows checks. A maintainer approves the first
  run for a new contributor. For human-authored branches in this repository targeting `main`,
  PR checks cover builds, types, packaging, scripts, browser and Windows. The merge queue runs
  the full suite on every candidate.

## What review to expect

A maintainer reviews each pull request and either asks for changes, merges it, or explains why it
does not fit. Changes to security, concurrency, data deletion or migrations get a closer review and
may take longer. A large change may be split into smaller pull requests.

## How this repository is organized

| Folder | What it holds |
| --- | --- |
| `packages/` | One folder per package; the [README](README.md#packages) lists the published ones |
| `docs/` | User and protocol documentation, starting with [Concepts](docs/concepts.md) |
| `examples/` | A sample bundle, an example recipe and a Views demo |
| `scripts/` | Build, packaging and CI checks |
| `specs/tla/` | Formal models of the concurrency mechanisms, checked in CI |

`CLAUDE.md` and `AGENTS.md` are instructions for the maintainers' coding agents. You do not need to
read them.

## For maintainers

The maintainers' process (release steps, CI lane topology, review tiers and records) is in the
[Maintainers' guide](docs/maintainers.md).
