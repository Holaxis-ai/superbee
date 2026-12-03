# Install and agent setup

The [README](../README.md#install) has the short version. This page covers supported platforms,
connecting an agent, and upgrading from the earlier package.

## Requirements

Superbee needs a supported Node.js 22, 24, or 26 release (22.14.0 minimum) on macOS, Linux or
WSL2. On native Windows, use Node.js 22.17.0 or later in the 22 line, 24.2.0 or later in the 24
line, or Node.js 26; the [package README](../packages/superbee/README.md#native-windows-local-projects)
lists what works natively on Windows.

```sh
npm install -g superbee
```

The npm package is one self-contained executable with no runtime dependencies. Stable releases
are published on npm's `latest` tag and prereleases on `next`. To try commands without installing
anything, run `npx -y superbee`; the agent integrations below need the global install.

## Connecting an agent

Superbee works with any agent that can run shell commands. Three optional pieces make that smoother:

- **The Agent Skill**: instructions your agent loads that teach it the commands. It carries
  guidance only and calls the installed CLI. `superbee skill install` writes it into the skill
  folders of Claude Code, Codex and OpenCode.
- **The SessionStart hook**: gives each new agent session a short orientation to the bundle and
  pulls a shared board. `superbee hook install` sets it up.
- **The MCP app**: opens Superbee documents and interactive Views inside AI clients that support
  MCP apps. It is installed separately; see the
  [MCP app guide](https://github.com/Holaxis-ai/superbee-plugins/blob/main/apps/mcp/README.md).

The easiest way to set up the first two is to ask your agent:

> Run `superbee setup` and follow its instructions.

`superbee setup` changes nothing itself. Its output is written for the agent: it lists the hosts it
knows (Claude Code, Claude Desktop, Codex and OpenCode), and once the agent names its host, setup
inspects the npm install, the skill, the hook and the bundle, then returns one next command at a
time. The agent runs each command, asking for your approval where needed, restarts when told to,
and reruns setup until it reports ready. After a CLI upgrade, session start reports an outdated
installed skill with the exact command that refreshes it.

### Cloud containers

In a fresh cloud container, install Superbee in the environment setup step, before the agent runs.
Generated hooks bind absolute Node and CLI paths from their installation, so a project hook copied
from a laptop does not work in a container. Configure the hook inside the environment and verify
startup in a fresh session. Startup pulls are best-effort; check an explicit `superbee sync`
receipt to confirm that edits were published.

## Upgrading from `@holaxis/aslite`

Superbee was previously published as `@holaxis/aslite` (AgentState Lite). Install `superbee`
alongside it, have your agent run `superbee setup` to migrate the integrations, then run
`npm uninstall -g @holaxis/aslite`. If setup returns `superbee setup migrate-state`, that command
copies validated older records into Superbee's private state folder and keeps every original byte;
it does not move project bundles.

Existing `.agentstate-lite/` bundles keep working. Rename a `.agentstate.json` binding to
`.superbee.json` (same contents), and rename the old environment variables
(`AGENTSTATE_LITE_ACTOR`, `ASLITE_NO_UPDATE_CHECK`, `AGENTSTATE_LITE_NO_AUTOPULL`) to their
`SUPERBEE_*` names. If valid `.superbee/` and `.agentstate-lite/` bundles exist at the same project
level, Superbee refuses to choose; move the one you do not use out of the project. If you used the
retired marketplace plugin, remove or disable it, then rerun `superbee setup`.
