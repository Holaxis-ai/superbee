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
  const skipped: unknown[] = [];
  const source = index.edgeSource({ onSkip: (skip) => void skipped.push(skip) });
  const edges = await findEdges(source, {});
  const page = await relationshipPage(source, documentId!, 30);
  process.stdout.write(JSON.stringify({ edges, skipped, page }));
} finally {
  index.close();
}
