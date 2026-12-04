// The private-state directory, and the legacy credential file name.
//
// `okf-config.json` held per-origin API keys (`remotes`) for the removed `--remote` client. Nothing
// reads it now; setup only notices it in an older release's state folder.
import { homedir } from "node:os";

import { userStateDir } from "./user-state.js";

export const CRED_FILE_NAME = "okf-config.json";

export function credentialsDir(home: string = homedir()): string {
  return userStateDir(home);
}
