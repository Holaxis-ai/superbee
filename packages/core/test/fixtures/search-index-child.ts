/**
 * Child for `search-index.test.ts`: opens the local search index for a bundle and prints one search
 * as JSON. With `warn` it then emits an unrelated ExperimentalWarning, which must still print.
 */
import { FilesystemBackend } from "../../src/backend.js";
import { searchDocuments } from "../../src/search/index.js";
import { openLocalSearchIndex } from "../../src/search-index.js";

const [root, indexPath, request, mode] = process.argv.slice(2);
const index = await openLocalSearchIndex({ backend: new FilesystemBackend(root!), root: root!, indexPath: indexPath! });
try {
  process.stdout.write(JSON.stringify(await searchDocuments(index, JSON.parse(request!))));
} finally {
  index.close();
}
if (mode === "warn") process.emitWarning("an unrelated experiment", "ExperimentalWarning");
