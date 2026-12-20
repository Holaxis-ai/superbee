import { renderUsage } from "../output.js";
// `superbee setup` — one read-only AXI conductor plus the private-state recovery leaves.

import { assertLocalCreationProject, resolveOnboardingRoute } from "../local-onboarding.js";
import { currentExistingGitBoard, distributionBinName } from "../runtime-context.js";
import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { unsafeProjectDir } from "../no-bundle-guidance.js";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseSelectorOrUsage } from "../args.js";
import { CONVENTIONAL_BUNDLE_DIR_NAME, LEGACY_CONVENTIONAL_BUNDLE_DIR_NAME, ownConventionalBoardRoot, resolveLocalBundleTarget, resolveProjectBinding, samePhysicalPath, type LocalBundleTarget } from "../bundle.js";
import { cliVersion } from "../build-identity.js";
import { detectBoardChannel } from "../board-runtime.js";
import type { ChannelDetection } from "@superbee/board-git";
import { CATALOG_FILE_NAME, catalogLabelCandidates, entryAvailable, registeredWorkspaces, type CatalogEntry } from "../catalog.js";
import { CLI_LEAVES } from "../command-spec.js";
import { commandToken } from "../command-text.js";
import { CliError } from "../errors.js";
import { CRED_FILE_NAME } from "../credentials.js";
import { SETUP_HOSTS, type SetupHost, type SetupHostId } from "../setup-hosts.js";
import { MCP_APP_INSTALL } from "../integration-guidance.js";
import { normalizeInstallScope, type InstallScope } from "../install-scope.js";
import { resolvePersistentInstallAuthority, type PersistentInstallAuthority } from "../install-authority.js";
import { cliInvocation } from "../invocation.js";
import { render, resolveMode } from "../output.js";
import {
  buildSetupPlan,
  bundleCapability,
  AGENT_SETUP_INSTRUCTION,
  SETUP_VERIFICATION,
  setupVerifyDescription,
  setupNextForCapability,
  setupStateCapability,
  setupProjectArgs,
  type SetupProjectSelection,
  type SetupHookHostState,
  type SetupPlan,
  type SetupAction,
  type SetupSkillHostState,
  type SetupWorkspaceState,
} from "../setup-plan.js";
import { inspectHookStatus, type HookStatusInspection } from "./hook.js";
import { setupHosted } from "./setup-hosted.js";
import { inspectSkillStatus, type SkillStatusInspection } from "./skill.js";
import {
  hardenUserState,
  inspectCanonicalUserStateRootDetail,
  legacyUserStateDir,
  quarantineUserState,
  resolveUserStatePolicy,
  supersededUserStateDirs,
  userStatePathDisplay,
  type UserStateInspection,
  type UserStateRecoveryReceipt,
} from "../user-state.js";

export const SETUP_USAGE = `superbee setup: inspect setup readiness and return the next action for the calling agent

Usage:
  superbee setup [--host codex|claude-code|claude-desktop|opencode]
                 [--scope project|user] [--project <dir> | --no-project] [--json]
  superbee setup harden-state [--json]
  superbee setup quarantine-state [--json]
  superbee setup hosted [--url <hosted-url>] [--workspace <id>] [--json]

Setup is an agent-driven workflow. The calling agent selects its exact host, executes the returned
next action, reports what it is doing, requests approval when \`approval.required\` is true, and
reruns setup until status is ready. Do not ask the user to copy or run setup commands unless the
agent cannot execute them. With --host, setup composes the existing distribution, Agent Skill,
SessionStart hook, local bundle, and private catalog inspectors into one
deterministic plan. It never writes configuration or treats detected software as mutation
authority. \`--json\` returns argv arrays plus mutation and approval metadata; a command template is
not executable until its placeholder value is chosen.

Pick a folder for this project's notes before setup creates its first notes folder (.superbee):
--project <dir> (--project . for the current folder), or --no-project to set this up later. The
folder may be empty and need not contain code or Git; it must exist, and it cannot be your home
folder, a folder above it, or a filesystem root. Without either flag, setup offers both as
runnable choices. An existing resolved bundle stays selected without a flag. Unrelated catalog
entries never pick a project. Project scope needs a project folder; --no-project is user scope
only. Run each returned argv from its action.cwd.

status, ready and complete describe configured readiness on disk, not live host activation.
Keep restart_required action receipts until the host is actually restarted/reloaded; a later ready
inspection cannot observe or clear that requirement. The MCP app has a separate opt-in installer.
${MCP_APP_INSTALL.guide}

Without --host, the command reports private-state health plus the four bounded supported host
surfaces. A required state remedy comes first; otherwise the calling agent selects the exact host.

A catalog entry preserves a workspace for explicit selection; it never selects that workspace
as the current project's context. Do not read, write, orient from, or sync a cataloged workspace
unless the current checkout resolves to it or the user explicitly selects it. If this checkout has
no bundle, setup reports that state without borrowing one from another project.

\`setup hosted\` signs in to hosted Superbee and records the default hosted workspace in one step:
relay the AUTH_REQUIRED link it returns to the person, then re-run it (see setup hosted --help).

Options:
  --host <id>           Exact host: codex, claude-code, claude-desktop, or opencode
  --scope <scope>       Skill and hook scope: user (default) or project
  --project <dir>       The folder for this project's notes (resolved to an absolute path)
  --no-project          Finish user-scope setup now and pick a project folder later
  --json                Emit compact JSON instead of TOON
  -h, --help            Show this help
`;

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function checkedProjectDir(dir: string, home: string, exists: (dir: string) => boolean): string {
  if (unsafeProjectDir(dir, home)) {
    throw new CliError("USAGE", `${dir} is your home folder, a folder above it, or a filesystem root; pick a project folder instead, for example --project ~/projects/<name>`, {
      help: `${cliInvocation()} setup --help`,
    });
  }
  if (!exists(dir)) {
    throw new CliError("USAGE", `project folder ${dir} does not exist; create it first, then rerun setup with --project ${commandToken(dir)}`, {
      help: `${cliInvocation()} setup --help`,
    });
  }
  return dir;
}

export interface SetupInspection {
  distribution: PersistentInstallAuthority;
  skill?: SkillStatusInspection;
  hook?: HookStatusInspection;
  projectHook?: HookStatusInspection;
  projectHookUnavailable?: boolean;
  workspace: SetupWorkspaceState;
  state: UserStateInspection;
}

export interface SetupDeps {
  stdout: (text: string) => void;
  cwd: () => string;
  home: () => string;
  inspectDistribution: () => PersistentInstallAuthority;
  inspectSkill: (scope: InstallScope) => SkillStatusInspection;
  inspectHook: (scope: InstallScope) => HookStatusInspection;
  resolveBundle: (startDir: string) => Promise<LocalBundleTarget>;
  inspectBoard: (startDir: string) => Promise<ChannelDetection>;
  listCatalog: (home: string) => Promise<(CatalogEntry & { available: boolean })[]>;
  inspectState: (home: string) => Promise<UserStateInspection>;
  hardenState: (home: string) => Promise<UserStateRecoveryReceipt>;
  quarantineState: (home: string) => Promise<UserStateRecoveryReceipt>;
  invocation: () => string;
  isDirectory: (dir: string) => boolean;
}

function setupHost(value: string | undefined): SetupHostId | undefined {
  return SETUP_HOSTS.find((target) => target.id === value)?.id;
}

function skillForHost(
  inspection: SkillStatusInspection | undefined,
  host: SetupHostId,
): SetupSkillHostState | undefined {
  if (!inspection) return undefined;
  if (host === "codex") return inspection.hosts.codex;
  if (host === "claude-code") return inspection.hosts.claude_code;
  if (host === "opencode") return inspection.hosts.opencode;
  return undefined;
}

function hookForHost(
  inspection: HookStatusInspection | undefined,
  host: SetupHostId,
): SetupHookHostState | undefined {
  if (!inspection || host === "claude-desktop") return undefined;
  return host === "codex"
    ? inspection.hosts.codex
    : host === "claude-code"
      ? inspection.hosts.claude_code
      : inspection.hosts.opencode;
}

function planForHost(
  inspection: SetupInspection,
  host: SetupHostId,
  scope: InstallScope,
  invocation: readonly string[],
  projectSelection: SetupProjectSelection,
  cwd: string,
  cwdOfferable = true,
): SetupPlan {
  return buildSetupPlan({
    host,
    scope,
    projectSelection,
    cwd,
    cwdOfferable,
    distribution: {
      ...inspection.distribution,
      persistent: inspection.distribution.allowed
        && inspection.distribution.evidence.executable_path !== null
        && inspection.distribution.evidence.runtime_path !== null,
    },
    skill: skillForHost(inspection.skill, host),
    hook: hookForHost(inspection.hook, host),
    projectHook: scope === "user" ? hookForHost(inspection.projectHook, host) : undefined,
    projectHookUnavailable: scope === "user" && inspection.projectHookUnavailable === true,
    workspace: inspection.workspace,
    state: inspection.state,
    invocation,
    version: cliVersion(),
  });
}

export async function inspectSetupBoard(startDir: string): Promise<ChannelDetection> {
  const binding = await resolveProjectBinding(startDir);
  // Only the existing binding authority may route discovery back to this checkout.
  const boardRoot = binding ? await ownConventionalBoardRoot(binding) : startDir;
  if (!boardRoot) throw new CliError("NOT_FOUND", "the project binding is unresolved");
  return detectBoardChannel(boardRoot, { budget: { fetchTimeoutMs: 2000, connectTimeoutSeconds: 2 } });
}

async function inspectProjectBundle(deps: SetupDeps) {
  let selected: LocalBundleTarget | undefined;
  let bundle: SetupWorkspaceState["bundle"] = "absent";
  let recovery: string | undefined;
  try {
    selected = await deps.resolveBundle(deps.cwd());
    bundle = "selected";
  } catch (error) {
    bundle = error instanceof CliError && error.code === "NOT_FOUND" ? "absent" : "unreadable";
    // A bound path that must change before any bundle can be created or provisioned there is
    // blocked, not absent: board detection would otherwise recommend a sync that cannot succeed.
    if (error instanceof CliError && (bundle === "unreadable" || error.details?.binding_target_blocked !== undefined)) {
      bundle = "unreadable";
      if (error.help) recovery = error.help;
    }
  }
  return { bundle, selected, recovery };
}

async function inspectWorkspace(deps: SetupDeps, projectSelection: SetupProjectSelection): Promise<SetupWorkspaceState> {
  if (projectSelection === "deferred") {
    return { bundle: "not_checked", catalog: "not_checked", selected_registered: false };
  }
  let { bundle, selected, recovery } = await inspectProjectBundle(deps);
  let board: ChannelDetection | undefined;
  if (bundle === "absent" && projectSelection === "confirmed") {
    try {
      board = await deps.inspectBoard(deps.cwd());
    } catch {
      // A binding or discovery conflict is not evidence for creating a replacement bundle.
      bundle = "unreadable";
    }
  }
  try {
    const entries = await deps.listCatalog(deps.home());
    const available = entries.filter((entry) => entry.available);
    // A label named after the project folder (the bundle's own folder when one is selected), so
    // the catalog row is runnable; the first free of the name and its numbered variants.
    const root = selected?.canonicalRoot;
    const projectFolder = root === undefined ? deps.cwd()
      : [CONVENTIONAL_BUNDLE_DIR_NAME, LEGACY_CONVENTIONAL_BUNDLE_DIR_NAME].includes(basename(root)) ? dirname(root) : root;
    const taken = new Set(entries.map((entry) => entry.label));
    const catalogLabel = catalogLabelCandidates(basename(projectFolder)).find((label) => !taken.has(label));
    return {
      bundle,
      ...(recovery ? { recovery } : {}),
      ...(board ? { board } : {}),
      ...(catalogLabel ? { catalog_label: catalogLabel } : {}),
      catalog: available.length > 0 ? "ready" : "empty",
      selected_registered: selected !== undefined
        && available.some((entry) => samePhysicalPath(entry.locator.path, selected!.canonicalRoot)),
    };
  } catch {
    return { bundle, ...(recovery ? { recovery } : {}), ...(board ? { board } : {}), catalog: "unreadable", selected_registered: false };
  }
}

async function inspectAll(
  scope: InstallScope,
  targets: readonly SetupHost[],
  deps: SetupDeps,
  projectSelection: SetupProjectSelection,
): Promise<SetupInspection> {
  let skill: SkillStatusInspection | undefined;
  let hook: HookStatusInspection | undefined;
  let projectHook: HookStatusInspection | undefined;
  let projectHookUnavailable = false;
  const workspace = await inspectWorkspace(deps, projectSelection);
  const canInspectProject = projectSelection === "confirmed" || workspace.bundle === "selected";
  if ((scope === "user" || canInspectProject) && targets.some((target) => target.id === "codex" || target.id === "claude-code" || target.id === "opencode")) {
    try {
      skill = deps.inspectSkill(scope);
    } catch {
      skill = undefined;
    }
  }
  if ((scope === "user" || canInspectProject) && targets.some((target) => target.id !== "claude-desktop")) {
    try {
      hook = deps.inspectHook(scope);
    } catch {
      hook = undefined;
    }
    if (scope === "user" && canInspectProject) {
      try {
        projectHook = deps.inspectHook("project");
      } catch {
        projectHook = undefined;
        projectHookUnavailable = true;
      }
    }
  }
  const state = await deps.inspectState(deps.home());
  return {
    distribution: deps.inspectDistribution(),
    skill,
    hook,
    projectHook,
    projectHookUnavailable,
    workspace,
    state,
  };
}

/** The last release whose `setup migrate-state` copies private state from an older location. */
const LAST_MIGRATING_RELEASE = "superbee@0.4.10";
const OLDER_STATE_RECORDS = [CATALOG_FILE_NAME, CRED_FILE_NAME, "view-authorizations"];

/**
 * The private-state row of setup. State an older release kept elsewhere (`~/.agentstate`, or a
 * pre-release `~/.config/superbee`) is not read or copied: while no current root exists, setup stops
 * and names the last release that copies it.
 */
export async function inspectUserState(home: string): Promise<UserStateInspection> {
  const policy = resolveUserStatePolicy(home);
  if (policy.state === "blocked") {
    return { state: "blocked", reason: policy.reason ?? "the selected host private-state location is unavailable", command: "superbee setup" };
  }
  const canonical = await inspectCanonicalUserStateRootDetail(home);
  if (canonical.state === "ready") {
    return canonical.hardening === "loose"
      ? { state: "repairable", reason: "the canonical Superbee user-state root is recognized but its permissions are group- or world-accessible", command: `${distributionBinName()} setup harden-state` }
      : { state: "ready", reason: "the canonical Superbee user-state root is ready" };
  }
  if (canonical.state === "conflict") {
    return { state: "blocked", reason: "the canonical Superbee user-state root is unrecognized", command: `${distributionBinName()} setup quarantine-state` };
  }
  for (const root of [legacyUserStateDir(home), ...supersededUserStateDirs(home)]) {
    if (OLDER_STATE_RECORDS.some((name) => pathExists(join(root, name)))) {
      return {
        state: "blocked",
        reason: `${userStatePathDisplay(home, root)} holds private state from an older release, which this version does not copy; copy it with the last release that does, or move that folder aside to start fresh`,
        command: `npx ${LAST_MIGRATING_RELEASE} setup migrate-state`,
      };
    }
  }
  return { state: "fresh", reason: "no Superbee user-state root exists yet" };
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

const LOCAL_SETUP_USAGE = "superbee setup [--project <folder> | --no-project] [--json]\nChoose a folder for a local bundle, then follow each action from its cwd. Existing standalone Git boards can be listed and read.";
const FIRST_NOTE = "notes/first-note";

async function inspectLocalSetup(deps: SetupDeps, selection: SetupProjectSelection, cwdOfferable: boolean) {
  const cwd = deps.cwd();
  const invocation = deps.invocation().split(/\s+/);
  const verify: SetupAction = {
    action: "run", command: [...invocation, "setup", ...setupProjectArgs(selection, cwd), "--json"],
    cwd, description: "Inspect the selected project again.", mutates: false, approval: { required: false, reason: null },
  };
  const state = selection === "deferred" || !cwdOfferable
    ? { bundle: "not_checked" as const, selected: undefined, recovery: undefined }
    : await inspectProjectBundle(deps);
  const capability = bundleCapability({
    cwd, cwdOfferable, projectSelection: selection, scope: "user",
    workspace: { bundle: state.bundle, recovery: state.recovery, catalog: "not_checked", selected_registered: false },
  });
  let next = setupNextForCapability(capability, invocation, cwd);
  let example: { create: SetupAction; read: SetupAction } | undefined;
  if (selection === "confirmed" && state.bundle === "absent") {
    await assertLocalCreationProject(cwd);
  }
  if (state.selected) {
    const root = state.selected.canonicalRoot;
    const route = await resolveOnboardingRoute(root, undefined, cwd);
    if (route.kind === "standalone-board") {
      next = { ...verify, command: [...invocation, "list", "--dir", root, "--json"], description: "List the documents in the selected standalone Git board." };
    } else {
      example = {
        create: {
          action: "run", cwd, command: [...invocation, "doc", "write", FIRST_NOTE, "--create-only",
            "--type", "Note", "--title", "First note", "--body", "My first Superbee note.", "--dir", root, "--json"],
          description: "Optionally create a local note. Choose your own ID, title and body.",
          mutates: true, approval: { required: true, reason: "This creates a document in the selected local bundle." },
        },
        read: { ...verify, command: [...invocation, "doc", "read", FIRST_NOTE, "--dir", root, "--json"], description: "Read the note using the ID you created." },
      };
    }
  }
  const ready = selection === "deferred" || state.bundle === "selected";
  return {
    schema_version: 2, protocol: "agent_setup_v1", mode: "local", ready, complete: ready,
    status: ready ? "ready" : next?.action === "inspect" ? "blocked" : "action_required",
    agent_instruction: "Choose the project with the user. Execute each action as argv from its cwd, with approval when required. Rerun verify after each change. Once ready, the optional example shows how to create and read a note.",
    workspace: { current_project_bundle: state.bundle, root: state.selected?.canonicalRoot ?? null },
    capabilities: [capability], verify, ...(next ? { next } : {}), ...(example ? { example } : {}),
  };
}

export async function setup(argv: string[], injected: Partial<SetupDeps> = {}): Promise<void> {
  const stdout = injected.stdout ?? ((text: string) => void process.stdout.write(text));
  const local = currentExistingGitBoard()?.localOnboarding;
  // The one setup leaf that signs in: its own flags (a hosted URL, not an agent host id).
  if (!local && argv[0] === "hosted") {
    await setupHosted(argv.slice(1), { stdout });
    return;
  }
  const parsed = parseSelectorOrUsage(
    () => parseArgs({
      args: argv,
      options: {
        host: { type: "string" },
        scope: { type: "string" },
        project: { type: "string" },
        "no-project": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
    }),
    "setup",
    (positionals) => {
      if (positionals.length === 0) {
        return {
          kind: "selected",
          leaf: CLI_LEAVES.setup,
          data: [],
          payload: { action: "inspect" as "inspect" | "harden" | "quarantine" },
        };
      }
      const [subcommand, ...data] = positionals;
      if (subcommand === "harden-state") {
        return {
          kind: "selected",
          leaf: CLI_LEAVES.setupHardenState,
          data,
          payload: { action: "harden" as "inspect" | "harden" | "quarantine" },
        };
      }
      if (subcommand === "quarantine-state") {
        return {
          kind: "selected",
          leaf: CLI_LEAVES.setupQuarantineState,
          data,
          payload: { action: "quarantine" as "inspect" | "harden" | "quarantine" },
        };
      }
      return { kind: "unknown", token: subcommand };
    },
  );
  const { values } = parsed;
  if (values.help) {
    stdout(renderUsage(local ? LOCAL_SETUP_USAGE : SETUP_USAGE));
    return;
  }
  if (local && (parsed.selection.kind !== "selected" || parsed.selection.payload.action !== "inspect" || values.host !== undefined || values.scope !== undefined)) {
    throw new CliError("USAGE", "This install supports local project setup.", { help: LOCAL_SETUP_USAGE });
  }
  if (parsed.selection.kind === "unknown" || parsed.selection.kind === "navigation") {
    throw new CliError("USAGE", `unknown setup subcommand: ${parsed.selection.kind === "unknown" ? parsed.selection.token : ""}`, {
      help: `${cliInvocation()} setup --help`,
    });
  }
  const scope = normalizeInstallScope(values.scope ?? "user");
  if (!scope) {
    throw new CliError("USAGE", `unsupported setup scope: ${values.scope} (expected project|user)`, {
      help: `${cliInvocation()} setup --scope project|user`,
    });
  }
  const requestedHost = setupHost(values.host);
  if (values.host !== undefined && !requestedHost) {
    throw new CliError("USAGE", `unknown setup host '${values.host}'`, {
      details: { supported_hosts: SETUP_HOSTS.map(({ id }) => id) },
      help: `${cliInvocation()} setup --host <id>`,
    });
  }
  if (values.project !== undefined && values["no-project"]) {
    throw new CliError("USAGE", "--project and --no-project cannot be combined", { help: `${cliInvocation()} setup --help` });
  }
  if (values["no-project"] && scope === "project") {
    throw new CliError("USAGE", "--no-project needs user scope; project scope needs a project folder (--project <dir>)", { help: `${cliInvocation()} setup --help` });
  }
  const projectSelection: SetupProjectSelection = values["no-project"] ? "deferred" : values.project !== undefined ? "confirmed" : "unselected";
  const home = (injected.home ?? homedir)();
  const launchDir = resolve(injected.cwd?.() ?? process.cwd());
  const cwd = values.project !== undefined ? checkedProjectDir(resolve(launchDir, values.project), home, injected.isDirectory ?? isDirectory) : launchDir;
  const cwdOfferable = !unsafeProjectDir(cwd, home);
  const deps: SetupDeps = {
    stdout,
    cwd: () => cwd,
    home: () => home,
    inspectDistribution: injected.inspectDistribution ?? (() => resolvePersistentInstallAuthority()),
    inspectSkill: injected.inspectSkill ?? ((selectedScope) => inspectSkillStatus(selectedScope, { cwd })),
    inspectHook: injected.inspectHook ?? ((selectedScope) => inspectHookStatus(selectedScope, { cwd })),
    resolveBundle: injected.resolveBundle ?? ((startDir) => resolveLocalBundleTarget(undefined, startDir)),
    inspectBoard: injected.inspectBoard ?? inspectSetupBoard,
    listCatalog: injected.listCatalog ?? (async (home) => Promise.all(
      (await registeredWorkspaces(home)).map(async (entry) => ({ ...entry, available: await entryAvailable(entry) })),
    )),
    inspectState: injected.inspectState ?? inspectUserState,
    hardenState: injected.hardenState ?? hardenUserState,
    quarantineState: injected.quarantineState ?? quarantineUserState,
    invocation: injected.invocation ?? cliInvocation,
    isDirectory: injected.isDirectory ?? isDirectory,
  };
  if (local) {
    stdout(render({ setup: await inspectLocalSetup(deps, projectSelection, cwdOfferable) }, resolveMode(values)));
    return;
  }
  if (parsed.selection.kind === "selected" && parsed.selection.payload.action !== "inspect") {
    if (values.host !== undefined || values.scope !== undefined || values.project !== undefined || values["no-project"] !== undefined) {
      throw new CliError("USAGE", `setup ${parsed.selection.payload.action}-state does not accept --host, --scope, --project or --no-project`, {
        help: `${cliInvocation()} setup ${parsed.selection.payload.action}-state [--json]`,
      });
    }
    try {
      if (parsed.selection.payload.action === "harden") {
        stdout(render({ state_recovery: await deps.hardenState(deps.home()) }, resolveMode(values)));
      } else {
        stdout(render({ state_recovery: await deps.quarantineState(deps.home()) }, resolveMode(values)));
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("CONFLICT", error instanceof Error ? error.message : "private-state recovery failed", {
        help: `${cliInvocation()} setup`,
      });
    }
    return;
  }
  if (requestedHost) {
    const target = SETUP_HOSTS.find((candidate) => candidate.id === requestedHost)!;
    const inspection = await inspectAll(scope, [target], deps, projectSelection);
    stdout(render({ setup: planForHost(inspection, requestedHost, scope, deps.invocation().split(/\s+/), projectSelection, cwd, cwdOfferable) }, resolveMode(values)));
    return;
  }
  const inspection = await inspectAll(scope, SETUP_HOSTS, deps, projectSelection);
  const invocation = deps.invocation().split(/\s+/);
  const state = setupStateCapability(inspection.state);
  const stateNext = setupNextForCapability(state, invocation, cwd);
  const hosts = SETUP_HOSTS.map((target) => {
    const plan = planForHost(inspection, target.id, scope, invocation, projectSelection, cwd, cwdOfferable);
    return {
      id: target.id,
      label: target.label,
      ready: plan.ready,
      complete: plan.complete,
      action: {
        action: "run" as const,
        command: [...invocation, "setup", "--host", target.id, "--scope", scope, ...setupProjectArgs(projectSelection, cwd), "--json"],
        cwd,
        description: `Inspect setup readiness for ${target.label}.`,
        mutates: false,
        approval: { required: false, reason: null },
      },
    };
  });
  stdout(render({
    setup: {
      schema_version: 2,
      protocol: "agent_setup_v1",
      status: stateNext?.action === "inspect" ? "blocked" : "action_required",
      agent_instruction: AGENT_SETUP_INSTRUCTION,
      mode: "select_host",
      scope,
      optional_mcp_app: MCP_APP_INSTALL,
      verification: SETUP_VERIFICATION,
      verify: {
        action: "run",
        command: [...invocation, "setup", "--scope", scope, ...setupProjectArgs(projectSelection, cwd), "--json"],
        cwd,
        description: setupVerifyDescription(undefined),
        mutates: false,
        approval: { required: false, reason: null },
      },
      hosts,
      capabilities: [state],
      next: stateNext ?? {
        action: "select_host",
        cwd,
        description: "Identify the exact host running this agent, then execute that host row's action.",
        mutates: false,
        approval: { required: false, reason: null },
      },
    },
  }, resolveMode(values)));
}
