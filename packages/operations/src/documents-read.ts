/** `documents.read.v1`: one whole document and its version, by id. */
import { readDocVersioned } from "@superbee/core/engine";
import { documentsReadContract } from "./documents-read-contract.js";
import { defineOperation } from "./operation.js";

// Core refuses unsafe ids and the reserved index and log files, then reads. The document is
// rebuilt so its key order is the wire's whatever order a store returns.
export const documentsRead = defineOperation(documentsReadContract, async ({ store }, { documentId }) => {
  const { doc, version } = await readDocVersioned(store, documentId);
  return { document: { id: doc.id, frontmatter: doc.frontmatter, body: doc.body }, version };
});
