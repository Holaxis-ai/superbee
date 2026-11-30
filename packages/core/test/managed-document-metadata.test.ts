import assert from "node:assert/strict";
import test from "node:test";

import { isManagedDocumentMetadataField, MANAGED_DOCUMENT_METADATA_FIELDS } from "../src/index.js";

test("the managed metadata list is data, and the predicate answers exactly that list", () => {
  assert.deepEqual([...MANAGED_DOCUMENT_METADATA_FIELDS], ["generated", "verified", "superbee_updated_by", "actor", "timestamp"]);
  assert.ok(Object.isFrozen(MANAGED_DOCUMENT_METADATA_FIELDS));
  for (const field of MANAGED_DOCUMENT_METADATA_FIELDS) assert.equal(isManagedDocumentMetadataField(field), true, field);
  for (const field of ["okf_version", "type", "title", "Generated", "generated.at", ""]) {
    assert.equal(isManagedDocumentMetadataField(field), false, field);
  }
});
