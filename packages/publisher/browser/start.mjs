import { registrationHost } from "./host.mjs";
import { registerLocalTools } from "./registration.ts";

// The static publisher supplies paths and the digest of the reviewed data.
export function activate({ identity, engine, data, integrity }) {
  const descriptors = TOOLS;
  const host = registrationHost(window, descriptors);
  if (!host?.registerTool) return;
  async function load() {
    const [runtime, response] = await Promise.all([
      import(engine),
      fetch(data, { integrity, redirect: "error", credentials: "omit", mode: "same-origin" }),
    ]);
    if (!response.ok) throw Error("Unavailable publication");
    return runtime.open(await response.json(), identity);
  }
  let ready;
  const tools = descriptors.map((tool) => ({
    ...tool,
    async execute(input, { signal }) {
      ready ??= load().catch((error) => {
        ready = undefined;
        throw error;
      });
      try {
        const run = await ready;
        return await run(tool.implementationId, input, signal);
      } catch {
        return {
          ok: false,
          error: { code: "backend_unavailable", retryable: true, message: "Reload the site and retry." },
        };
      }
    },
  }));
  const handle = registerLocalTools({ host, owner: "superbee-publisher", identity, tools });
  host.wait(handle.settled);
  addEventListener("pagehide", (event) => {
    if (!event.persisted) handle.dispose();
  });
}

activate(SITE_CONFIG);
