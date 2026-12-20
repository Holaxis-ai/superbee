export { registerLocalTools, registerForwardedTools } from "./dist/registration.js";
import type { LocalHostV1 } from "./dist/registration.js";
export declare function resolveWebMcpHost(page?: Window): (LocalHostV1 & {
  waitForToolsUntil?(ready: Promise<void>): void;
}) | undefined;
