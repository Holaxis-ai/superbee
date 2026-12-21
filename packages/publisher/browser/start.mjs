import { registrationHost } from "./host.mjs";
import { registerLocalTools } from "./registration.ts";
import { installSearch } from "./reader-search.mjs";

// A reader and the page's tools share one lazy runtime and one verified corpus.
const { identity, engine, data, integrity } = SITE_CONFIG;
async function load() {
  const [runtime, response] = await Promise.all([
    import(engine),
    fetch(data, { integrity, redirect: "error", credentials: "omit", mode: "same-origin" }),
  ]);
  if (!response.ok) throw Error("Unavailable publication");
  return runtime.open(await response.json(), identity);
}
let ready;
function site() {
  return (ready ??= load().catch((error) => {
    ready = undefined;
    throw error;
  }));
}

function activate(descriptors) {
  const host = registrationHost(window, descriptors);
  if (!host?.registerTool) return;
  const tools = descriptors.map((tool) => ({
    ...tool,
    async execute(input, { signal }) {
      try {
        const { run } = await site();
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

if (SEARCH) installSearch(document.querySelector("[data-reader-search]"), site);
if (TOOLS) activate(TOOLS);
