/**
 * Contracts only: schemas, refusals, envelopes, JSON Schema and canonical JSON, with no engine
 * code. A client that validates or advertises imports this entry; a door that runs imports ".".
 */
export {
  OperationRefusal,
  REFUSAL_CODES,
  REFUSAL_MESSAGES,
  RETRYABLE_BY_DEFAULT,
  RUN_REFUSALS,
  answerSchema,
  defineContract,
  defineOperation,
  envelopeSchema,
  refusal,
  type Operation,
  type OperationAnswer,
  type OperationContext,
  type OperationContract,
  type RefusalAnswer,
  type RefusalCode,
  type StorePorts,
} from "./operation.js";
export { documentIdSchema, frontmatterSchema, versionSchema } from "./document-schemas.js";
export { documentsReadContract } from "./documents-read-contract.js";
export { advertisedAs, integer, jsonSchema, utcTimestamp } from "./json-schema.js";
export {
  ResultTooLargeError,
  canonicalGraphJson,
  canonicalJson,
  canonicalJsonByteLength,
} from "./canonical-json.js";
