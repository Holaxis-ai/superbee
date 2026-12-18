/**
 * `agentstate-lite ui` — the CLI command that boots the local web UI.
 * Runs the command function in-process against a real temp filesystem bundle (injectable
 * `bootUiServer`/`waitForShutdown`, no real OS signals, no lingering listener after a test exits).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:net";
import { EventEmitter } from "node:events";
import { spawnSync, type ChildProcess, type spawn as spawnType } from "node:child_process";

import { initBundle, writeDoc } from "@superbee/core";
import { defaultOpenBrowser, ui } from "../src/commands/ui.js";
import { docOpen } from "../src/commands/doc/open.js";
import { bootUiServer } from "../src/ui/server.js";
import { CliError } from "../src/errors.js";
import { BUNDLE_NAME_DOC_ID, BUNDLE_NAME_DOC_TYPE } from "../src/bundle-name.js";
import { CONVENTIONAL_BUNDLE_DIR_NAME } from "../src/bundle.js";

test("abandon is rejected outside ui stop before opening a bundle or listener", async () => {
  const usage = (error: unknown) => error instanceof CliError && error.code === "USAGE" && /abandon/.test(error.message);
  await assert.rejects(() => ui(["--abandon", "--dir", "/missing/probe-bundle"]), usage);
  await assert.rejects(() => ui(["--status", "--abandon", "--dir", "/missing/probe-bundle"]), usage);
  await assert.rejects(() => docOpen(["docs/core", "--abandon", "--dir", "/missing/probe-bundle"]), usage);
});

async function makeFixtureBundle(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "agentstate-lite-ui-test-"));
  await initBundle(dir, { okfVersion: "0.2" });
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function bindThrowawayListener(): Promise<{ port: number; close: () => Promise<void> }> {
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("failed to bind a throwaway TCP address");
  return { port: addr.port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("browser launch contains an asynchronous missing-opener error", async () => {
  const child = new EventEmitter() as ChildProcess;
  let unrefCalled = false;
  child.unref = () => {
    unrefCalled = true;
    return child;
  };
  const spawnMissing = (() => {
    queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" })));
    return child;
  }) as typeof spawnType;

  defaultOpenBrowser("http://127.0.0.1:4818/?token=test", spawnMissing);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(unrefCalled, true);
});

test("ui --help: prints usage and does not boot a server", async () => {
  let out = "";
  let booted = false;
  await ui(["--help"], {
    stdout: (s) => (out += s),
    bootUiServer: async (opts) => {
      booted = true;
      return bootUiServer(opts);
    },
    waitForShutdown: () => Promise.resolve(),
    openBrowser: () => {},
  });
  assert.match(out, /superbee ui/);
  assert.equal(booted, false);
});

test("doc open --help: teaches the exact-document browser path and does not boot a server", async () => {
  let out = "";
  let booted = false;
  await docOpen(["--help"], {
    stdout: (s) => (out += s),
    bootUiServer: async (opts) => {
      booted = true;
      return bootUiServer(opts);
    },
    waitForShutdown: () => Promise.resolve(),
    openBrowser: () => {},
  });
  assert.match(out, /superbee doc open <id>/);
  assert.match(out, /existing local web UI/);
  assert.equal(booted, false);
});

for (const scenario of ["legacy", "offered", "new-tab"] as const) test(`doc open verifies its target and respects ${scenario} presentation`, async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  const home = await mkdtemp(path.join(tmpdir(), "superbee-managed-ui-home-"));
  await writeDoc(
    { root: dir },
    { id: "docs/review", frontmatter: { type: "Doc", title: "Review me" }, body: "# Evidence" },
  );
  try {
    let out = "";
    let opened: string | undefined;
    let workerInput: import("../src/ui/managed-authority.js").ManagedUiWorkerInput | undefined;
    await docOpen(["docs/review", "--dir", dir, "--port", "0", "--json", ...(scenario === "new-tab" ? ["--new-tab"] : [])], {
      stdout: (s) => (out += s),
      openBrowser: (url) => {
        opened = url;
      },
      managedController: {
        home,
        spawnWorker: async (input) => {
          workerInput = input;
          return {
            host: "127.0.0.1",
            port: 49152,
            browser_token: "browser-secret",
            launch_nonce: "launch-one",
            pid: 42,
            started_at: "2026-09-01T00:00:00.000Z",
          };
        },
        fetch: (async (target, init) => {
          const pathname = new URL(String(target)).pathname;
          if (pathname.endsWith("/status")) {
            return Response.json({
              protocol: 1,
              mode: "dir",
              authority_key: workerInput!.authority.key,
              bundle_root: workerInput!.authority.bundle_root,
              launch_root: workerInput!.authority.launch_root,
              actor: workerInput!.authority.actor,
              launch_nonce: "launch-one",
              state: "ready",
              active_clients: 0,
            });
          }
          assert.equal(init?.method, "POST");
          if (pathname.endsWith("/document-offer")) {
            assert.notEqual(scenario, "new-tab");
            assert.deepEqual(JSON.parse(String(init?.body)), { kind: "document", id: "docs/review" });
            return scenario === "legacy" ? new Response(null, { status: 404 }) : Response.json({ launch_nonce: "launch-one", documentId: "docs/review", openBrowser: false, expiresAt: Date.now() + 60_000 });
          }
          return Response.json({ adopted: true, launch_nonce: "launch-one" });
        }) as typeof fetch,
      },
    });
    const receipt = JSON.parse(out);
    const url = new URL(receipt.url);
    assert.equal(receipt.ui, "managed");
    assert.equal(receipt.state, "started");
    assert.equal(receipt.document, "docs/review");
    assert.equal(url.searchParams.get("view"), "doc");
    assert.equal(url.searchParams.get("id"), "docs/review");
    assert.ok(url.searchParams.get("token"));
    assert.equal(opened, scenario === "offered" ? undefined : receipt.url);
    assert.equal(receipt.presentation, scenario === "offered" ? "offered" : "open_requested");
    assert.equal(workerInput!.authority.bundle_root, await realpath(dir));
    assert.equal(workerInput!.authority.launch_root, path.resolve(dir));
    assert.equal(workerInput!.launch_identity.canonical_root, await realpath(dir));
    assert.ok(Date.parse(workerInput!.startup_deadline_at) > Date.now());
  } finally {
    await cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

test("managed worker preserves an indexless project-binding boundary beside an indexed conventional child", async () => {
  const project = await mkdtemp(path.join(tmpdir(), "superbee-managed-binding-boundary-"));
  const home = await mkdtemp(path.join(tmpdir(), "superbee-managed-binding-home-"));
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../superbee/dist/superbee.mjs");
  await writeDoc(
    { root: project },
    { id: "docs/root-only", frontmatter: { type: "Doc", title: "Root only" }, body: "# Root only" },
  );
  await initBundle(path.join(project, ".superbee"), { okfVersion: "0.2" });
  await writeFile(path.join(project, ".superbee.json"), JSON.stringify({ bundle: "." }));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    PATH: "",
  };
  try {
    const opened = spawnSync(process.execPath, [cli, "doc", "open", "docs/root-only", "--json"], {
      cwd: project,
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(opened.status, 0, opened.stderr || opened.stdout);
    const receipt = JSON.parse(opened.stdout) as { url: string; root: string };
    assert.equal(receipt.root, await realpath(project));
    assert.equal((await fetch(receipt.url)).status, 200);

    const stopped = spawnSync(process.execPath, [cli, "ui", "--stop", "--json"], {
      cwd: project,
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout);
    assert.equal((JSON.parse(stopped.stdout) as { stopped: boolean }).stopped, true);
  } finally {
    spawnSync(process.execPath, [cli, "ui", "--stop", "--json"], { cwd: project, env, encoding: "utf8", timeout: 5_000 });
    await rm(project, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("managed authority converges canonically while preserving the selected lexical View-approval route", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  const shell = await mkdtemp(path.join(tmpdir(), "superbee-managed-route-"));
  const alias = path.join(shell, "bundle-alias");
  const home = path.join(shell, "home");
  await mkdir(home);
  await symlink(dir, alias, "dir");
  await writeDoc({ root: dir }, { id: "docs/route", frontmatter: { type: "Doc", title: "Route" }, body: "# Route" });
  let input: import("../src/ui/managed-authority.js").ManagedUiWorkerInput | undefined;
  try {
    await docOpen(["docs/route", "--dir", alias, "--json"], {
      stdout: () => {},
      openBrowser: () => {},
      managedController: {
        home,
        spawnWorker: async (value) => {
          input = value;
          return {
            host: "127.0.0.1",
            port: 49153,
            browser_token: "browser-secret",
            launch_nonce: "launch-route",
            pid: 43,
            started_at: "2026-09-01T00:00:00.000Z",
          };
        },
        fetch: (async (target, init) => {
          if (new URL(String(target)).pathname.endsWith("/document-offer")) return new Response(null, { status: 404 });
          if (new URL(String(target)).pathname.endsWith("/status")) {
            return Response.json({
              protocol: 1,
              mode: "dir",
              authority_key: input!.authority.key,
              bundle_root: input!.authority.bundle_root,
              launch_root: input!.authority.launch_root,
              actor: null,
              launch_nonce: "launch-route",
              state: "ready",
              active_clients: 0,
            });
          }
          assert.equal(init?.method, "POST");
          return Response.json({ adopted: true, launch_nonce: "launch-route" });
        }) as typeof fetch,
      },
    });
    assert.equal(input!.authority.bundle_root, await realpath(dir));
    assert.equal(input!.authority.launch_root, path.resolve(alias));
  } finally {
    await cleanup();
    await rm(shell, { recursive: true, force: true });
  }
});

test("the recovery command keeps an option-shaped document id positional", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  await writeDoc(
    { root: dir },
    { id: "--remote", frontmatter: { type: "Doc", title: "Option-shaped id" }, body: "# Safe" },
  );
  try {
    let recoveryCommand: string | null | undefined;
    await ui(["--dir", dir, "--port", "0", "--actor", "mike"], {
      stdout: () => {},
      bootUiServer: async (options) => {
        recoveryCommand = options.renderDocumentOpenCommand?.("--remote");
        return { host: "127.0.0.1", port: 49152, token: "test-token", close: async () => {} };
      },
      waitForShutdown: async () => {},
      openBrowser: () => {},
      writeUrlFile: async () => {},
      clearUrlFile: async () => {},
    });

    assert.match(recoveryCommand ?? "", /doc open --dir .* --port 0 --actor mike -- --remote$/);
  } finally {
    await cleanup();
  }
});

test("doc open refuses a missing document before booting or opening misleading UI", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  try {
    let booted = false;
    let opened = false;
    await assert.rejects(
      () =>
        docOpen(["docs/missing", "--dir", dir], {
          bootUiServer: async (opts) => {
            booted = true;
            return bootUiServer(opts);
          },
          waitForShutdown: () => Promise.resolve(),
          openBrowser: () => {
            opened = true;
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof CliError);
        assert.equal(error.code, "NOT_FOUND");
        assert.match(error.message, /docs\/missing/);
        return true;
      },
    );
    assert.equal(booted, false);
    assert.equal(opened, false);
  } finally {
    await cleanup();
  }
});

test("doc open refuses malformed Markdown before booting or opening misleading UI", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  await mkdir(path.join(dir, "docs"), { recursive: true });
  await writeFile(path.join(dir, "docs", "broken.md"), "---\ntype: [\n---\n# Broken\n", "utf8");
  try {
    let booted = false;
    let opened = false;
    await assert.rejects(
      () =>
        docOpen(["docs/broken", "--dir", dir], {
          bootUiServer: async (opts) => {
            booted = true;
            return bootUiServer(opts);
          },
          waitForShutdown: () => Promise.resolve(),
          openBrowser: () => {
            opened = true;
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof CliError);
        assert.equal(error.code, "RUNTIME");
        assert.match(error.message, /malformed frontmatter/);
        return true;
      },
    );
    assert.equal(booted, false);
    assert.equal(opened, false);
  } finally {
    await cleanup();
  }
});

test("ui --port abc: USAGE (exit 2), not a bare parse crash", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  try {
    await assert.rejects(
      () => ui(["--dir", dir, "--port", "abc"], { bootUiServer, waitForShutdown: () => Promise.resolve(), openBrowser: () => {} }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "USAGE");
        return true;
      },
    );
  } finally {
    await cleanup();
  }
});

test("ui --status rejects actor filtering rather than silently ignoring it", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  try {
    await assert.rejects(
      () => ui(["--status", "--dir", dir, "--actor", "mike"]),
      (error: unknown) => error instanceof CliError && error.code === "USAGE" && /does not accept --actor/.test(error.message),
    );
  } finally {
    await cleanup();
  }
});

test("ui --dir <missing>: NOT_FOUND (exit 6), delegated from openBundle", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "agentstate-lite-ui-empty-"));
  try {
    await assert.rejects(
      () => ui(["--dir", path.join(dir, "missing")], { bootUiServer, waitForShutdown: () => Promise.resolve(), openBrowser: () => {} }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "NOT_FOUND");
        assert.equal(err.exitCode, 6);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ui --port <in-use>: maps a real EADDRINUSE to a structured RUNTIME envelope (exit 1)", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  const listener = await bindThrowawayListener();
  try {
    await assert.rejects(
      () =>
        ui(["--dir", dir, "--port", String(listener.port)], {
          bootUiServer,
          waitForShutdown: () => Promise.resolve(),
          openBrowser: () => {},
        }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, "RUNTIME");
        assert.equal(err.exitCode, 1);
        assert.match(err.help ?? "", /--port 0/);
        return true;
      },
    );
  } finally {
    await listener.close();
    await cleanup();
  }
});

test("ui --dir: prints a tokenized receipt, boots a real listener enforcing the session gate, then closes cleanly on shutdown", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  try {
    let out = "";
    let opened: string | undefined;
    let resolveShutdown!: () => void;
    const shutdown = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });

    const run = ui(["--dir", dir, "--port", "0", "--json", "--open"], {
      stdout: (s) => (out += s),
      bootUiServer,
      waitForShutdown: () => shutdown,
      openBrowser: (url) => {
        opened = url;
      },
      // Inject no-ops so the test never writes to the real ~/.superbee-state/ui-url.
      writeUrlFile: async () => {},
      clearUrlFile: async () => {},
    });

    while (!out) await new Promise((r) => setTimeout(r, 5));
    const receipt = JSON.parse(out);
    assert.equal(receipt.ui, "listening");
    assert.equal(receipt.mode, "dir");
    assert.equal(receipt.root, dir);
    assert.match(receipt.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+$/);
    assert.equal(opened, receipt.url);

    const origin = new URL(receipt.url).origin;

    // No credentials at all -> 403, both for an asset request and a data request.
    assert.equal((await fetch(origin + "/")).status, 403);
    assert.equal((await fetch(origin + "/__ui/config")).status, 403);

    // The tokenized receipt URL authenticates AND exchanges the token for a session cookie.
    const first = await fetch(receipt.url);
    assert.equal(first.status, 200);
    assert.match(first.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    const setCookie = first.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(";")[0];

    const withCookie = await fetch(origin + "/__ui/config", { headers: { cookie: cookie ?? "" } });
    assert.equal(withCookie.status, 200);

    // A POST still needs X-Requested-With even with a valid cookie.
    const postNoHeader = await fetch(origin + "/__ui/operations", {
      method: "POST",
      headers: { cookie: cookie ?? "", "content-type": "application/json" },
      body: JSON.stringify({ operationId: "documents.query.v1", input: {} }),
    });
    assert.equal(postNoHeader.status, 403);

    resolveShutdown();
    await run;
    await assert.rejects(() => fetch(origin + "/__ui/config"));
  } finally {
    await cleanup();
  }
});

test("ui --dir with one document whose frontmatter is invalid YAML: the list, the View catalog and edges still load, and name the bad document", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  try {
    await writeDoc({ root: dir }, { id: "tasks/good", frontmatter: { type: "Task", title: "Good" }, body: "[bad](/tasks/bad.md)" });
    await writeDoc({ root: dir }, {
      id: "views-registry/board",
      frontmatter: { type: "View", title: "Board", entry: "views/board.html", access: "bundle-read" },
      body: "",
    });
    await mkdir(path.join(dir, "views"), { recursive: true });
    await writeFile(path.join(dir, "views", "board.html"), "<!doctype html><title>Board</title>");
    await writeDoc({ root: dir }, {
      id: "tasks/huge", frontmatter: { type: "Task", title: "Too big to list", notes: "x".repeat(20000) }, body: "",
    });
    // The incident's raw edit: an unquoted ': ' in a title.
    await writeFile(path.join(dir, "tasks", "bad.md"), "---\ntype: Task\ntitle: Import large bundles: archive upload\n---\nbody\n");

    let out = "";
    let resolveShutdown!: () => void;
    const shutdown = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });
    let run: Promise<void> | undefined;
    try {
      run = ui(["--dir", dir, "--port", "0", "--json"], {
        stdout: (s) => (out += s),
        bootUiServer,
        waitForShutdown: () => shutdown,
        openBrowser: () => {},
        writeUrlFile: async () => {},
        clearUrlFile: async () => {},
      });
      while (!out) await new Promise((r) => setTimeout(r, 5));
      const receipt = JSON.parse(out) as { url: string };
      const origin = new URL(receipt.url).origin;
      const cookie = ((await fetch(receipt.url)).headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const runRead = async (operationId: string, input: Record<string, unknown>, presentation?: { home: object } | { titles: string[] }) => {
        const response = await fetch(origin + "/__ui/operations", {
          method: "POST",
          headers: { cookie, "content-type": "application/json", "X-Requested-With": "superbee-ui", "X-Superbee-Inventory": "current" },
          body: JSON.stringify({ operationId, input, ...presentation }),
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.has("X-Superbee-Inventory"), operationId === "documents.query.v1");
        return (await response.json()) as { ok: boolean; data: Record<string, any> };
      };

      // Reader titles and Home must agree on the documents left out.
      const list = await runRead("documents.query.v1", { limit: 100, after: "" });
      assert.equal(list.ok, true, "one malformed document must not fail the document list");
      assert.ok(list.data.documents.some((row: { id: string }) => row.id === "tasks/good"));
      assert.deepEqual(list.data.skipped.map((row: { id: string }) => row.id), ["tasks/bad", "tasks/huge"]);

      const links = await runRead("documents.query.v1", { limit: 100, after: "" }, {
        titles: ["tasks/huge", "tasks/bad", "tasks/good", "tasks/missing"],
      });
      assert.deepEqual(links.data, { titles: [["tasks/good", "Good"]] });

      const home = await runRead("documents.query.v1", { limit: 100, after: "" }, { home: {} });
      assert.deepEqual(home.data.skipped, list.data.skipped);
      assert.ok(home.data.groups.some((group: { rows: { id: string }[] }) => group.rows.some(row => row.id === "tasks/good")));

      const views = await runRead("views.list.v1", {});
      assert.ok(views.data.views.some((row: { registryId: string }) => row.registryId === "views-registry/board"), "the registered View still lists");

      const edges = await runRead("documents.edges.v1", { from: "tasks/good" });
      assert.equal(edges.ok, true, "one malformed document must not fail the edges");
    } finally {
      resolveShutdown();
      await run;
    }
  } finally {
    await cleanup();
  }
});

test("ui --dir: a session holder cannot change a document through the UI server; nothing there skips the operations' write rules", async () => {
  const { dir, cleanup } = await makeFixtureBundle();
  try {
    await writeDoc({ root: dir }, { id: "tasks/x", frontmatter: { type: "Task", title: "X" }, body: "before" });
    const file = path.join(dir, "tasks", "x.md");
    const before = await readFile(file, "utf8");
    let out = "";
    let resolveShutdown!: () => void;
    const shutdown = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });
    const run = ui(["--dir", dir, "--port", "0", "--json"], {
      stdout: (s) => (out += s),
      bootUiServer,
      waitForShutdown: () => shutdown,
      openBrowser: () => {},
      writeUrlFile: async () => {},
      clearUrlFile: async () => {},
    });
    try {
      while (!out) await new Promise((r) => setTimeout(r, 5));
      const receipt = JSON.parse(out) as { url: string };
      const origin = new URL(receipt.url).origin;
      const cookie = ((await fetch(receipt.url)).headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const headers = { cookie, "content-type": "application/json", "X-Requested-With": "superbee-ui" };
      const doc = JSON.stringify({ frontmatter: { type: "Task", title: "X", status: "done" }, body: "after" });
      const attempts: [string, string, string | undefined][] = [
        ["PUT", "/v0/bundles/default/docs/tasks/x", doc],
        ["DELETE", "/v0/bundles/default/docs/tasks/x", undefined],
        ["PUT", "/v0/bundles/default/docs/docs/bundle", doc],
        ["POST", "/v0/bundles/default/operations", JSON.stringify({ operation: "put", id: "tasks/x" })],
        ["PUT", "/v0/bundles/default/blobs/views/x.html", "<p>x</p>"],
      ];
      for (const [method, route, body] of attempts) {
        const response = await fetch(origin + route, { method, headers, ...(body === undefined ? {} : { body }) });
        assert.equal(response.status, 405, `${method} ${route}`);
      }
      assert.equal(await readFile(file, "utf8"), before);
      await assert.rejects(readFile(path.join(dir, "docs", "bundle.md"), "utf8"));
    } finally {
      resolveShutdown();
      await run;
    }
  } finally {
    await cleanup();
  }
});

test("ui --dir over a CONVENTIONAL bundle: /__ui/config names the PROJECT (parent dir), and an explicit docs/bundle doc overrides it live (tasks/bundle-display-name)", async () => {
  // The field report's exact shape: the bundle rooted at `<project>/.agentstate-lite/`, which
  // used to make EVERY project's shell header/bridge hello read ".agentstate-lite".
  const tmp = await mkdtemp(path.join(tmpdir(), "agentstate-lite-ui-name-"));
  const bundleRoot = path.join(tmp, "my-project", CONVENTIONAL_BUNDLE_DIR_NAME);
  await mkdir(bundleRoot, { recursive: true });
  await initBundle(bundleRoot, { okfVersion: "0.2" });
  try {
    let out = "";
    let resolveShutdown!: () => void;
    const shutdown = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });
    const run = ui(["--dir", bundleRoot, "--port", "0", "--json"], {
      stdout: (s) => (out += s),
      bootUiServer,
      waitForShutdown: () => shutdown,
      openBrowser: () => {},
      writeUrlFile: async () => {},
      clearUrlFile: async () => {},
    });
    while (!out) await new Promise((r) => setTimeout(r, 5));
    const receipt = JSON.parse(out);
    const token = new URL(receipt.url).searchParams.get("token");

    // Chain rung (b): the conventional dir's PARENT — the project — not ".agentstate-lite".
    const config = await fetch(`${new URL(receipt.url).origin}/__ui/config?token=${token}`);
    assert.equal(config.status, 200);
    const body = (await config.json()) as { name: string; mode: string };
    assert.equal(body.mode, "dir");
    assert.equal(body.name, "my-project");

    // SILENT-APPROPRIATION guard (PR #67 review): an ORDINARY doc at the well-known id — any
    // type other than the marker — must NOT rename the project.
    await writeDoc({ root: bundleRoot }, { id: BUNDLE_NAME_DOC_ID, frontmatter: { type: "Doc", title: "Bundle Storage Reference" }, body: "" });
    const configOrdinary = await fetch(`${new URL(receipt.url).origin}/__ui/config?token=${token}`);
    assert.equal(((await configOrdinary.json()) as { name: string }).name, "my-project");

    // Chain rung (a), LIVE: writing the MARKER-typed doc changes the name on the next config
    // fetch with no server restart — the same JSON the shell header and the bridge's
    // hello.bundle.name render.
    await writeDoc({ root: bundleRoot }, { id: BUNDLE_NAME_DOC_ID, frontmatter: { type: BUNDLE_NAME_DOC_TYPE, title: "Renamed Project" }, body: "" });
    const config2 = await fetch(`${new URL(receipt.url).origin}/__ui/config?token=${token}`);
    const body2 = (await config2.json()) as { name: string };
    assert.equal(body2.name, "Renamed Project");

    resolveShutdown();
    await run;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
