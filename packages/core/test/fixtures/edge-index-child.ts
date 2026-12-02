/**
 * Child for `edge-index.test.ts`: opens the local index for a bundle and prints every edge, its
 * skipped documents and one relationship page as JSON.
 */
import { FilesystemBackend } from "../../src/backend.js";
import { findEdges } from "../../src/edges/index.js";
import { relationshipPage } from "../../src/relationships.js";
import { openLocalSearchIndex } from "../../src/search-index.js";

const [root, indexPath, documentId] = process.argv.slice(2);
const index = await openLocalSearchIndex({ backend: new FilesystemBackend(root!), root: root!, indexPath: indexPath! });
try {
  // A source answers `pending` when another process's refresh moved the file between its calls;
  // the read is then made again with a new source, as the CLI does.
  for (let attempt = 0; ; attempt++) {
    const skipped: unknown[] = [];
    const source = index.edgeSource({ onSkip: (skip) => void skipped.push(skip) });
    const edges = await findEdges(source, {});
    const page = await relationshipPage(source, documentId!, 30);
    if ((edges.status === "pending" || page.status === "pending") && attempt < 5) continue;
    process.stdout.write(JSON.stringify({ edges, skipped, page }));
    break;
  }
} finally {
  index.close();
}
