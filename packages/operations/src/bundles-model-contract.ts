/** `bundles.model.v1`'s contract: the bundle's declared Kinds and relationships, as Core projects
 * them, with the versions of the documents they came from. */
import { z } from "zod";
import { documentIdSchema, versionSchema } from "./document-schemas.js";
import { integer } from "./json-schema.js";
import { defineContract } from "./operation.js";
import { READ_INPUT_BYTES } from "./read-schemas.js";

/** The most Kind definitions a model reads. */
export const MODEL_MAX_CANDIDATES = 256;
export const MODEL_MAX_OUTPUT_BYTES = 256 * 1024;
/** The most registry warnings a model answers; more is `result_too_large`, never a cut list. */
export const MODEL_MAX_REGISTRY_WARNINGS = 256;
/** The OKF editions a model reads. */
export const modelEditionSchema = z.enum(["0.1", "0.2", "0.3"]);

/** The field types a Kind may declare in `fields.types`: Core's `KIND_FIELD_TYPES`, listed here so
 * the contract carries no engine import. A test fails when the two lists drift. */
export const KIND_FIELD_TYPES = [
  "date",
  "datetime",
  "https-url",
  "https-url-list",
  "integer",
  "number",
  "boolean",
  "slug",
  "string-list",
  "latitude",
  "longitude",
] as const;
export const fieldTypeSchema = z.enum(KIND_FIELD_TYPES);
/** The policies a Kind may declare in `undeclared_fields`: Core's `UNDECLARED_FIELDS_POLICIES`. */
export const KIND_UNDECLARED_FIELDS = ["warn", "error"] as const;

// Transport shape only. Core owns parsing and the projector owns semantics.
const strings = z.array(z.string());
const descriptions = z.record(z.string(), z.string());
const path = z.tuple([z.enum(["links", "expects_inbound"]), z.string()]);
const warningSchema = z
  .object({ code: z.string(), message: z.string(), field: z.string().optional(), severity: z.string().optional() })
  .strict();
export const domainModelSchema = z
  .object({
    schemaVersion: z.literal(0),
    kinds: z
      .array(
        z
          .object({
            id: z.string(),
            title: z.string(),
            governs: z.string(),
            description: z.string().optional(),
            path: z.string().optional(),
            fields: z
              .object({
                required: strings,
                optional: strings,
                values: z.record(z.string(), strings),
                terminal: z.record(z.string(), strings),
                descriptions,
                valueDescriptions: z.record(z.string(), descriptions).optional(),
                // Core's `fields.types`, only when the Kind declares one.
                types: z.record(z.string(), fieldTypeSchema).optional(),
              })
              .strict(),
            links: descriptions.optional(),
            linkDescriptions: descriptions.optional(),
            expectsInbound: descriptions.optional(),
            sections: strings.optional(),
            freshnessHorizon: z.string().optional(),
            // Core's parse of the raw horizon, only when it is well formed, so a client never
            // parses the `<n>(m|h|d)` grammar itself.
            freshnessHorizonMs: integer().positive().optional(),
            browseCollapsed: z.boolean().optional(),
            // Core's reading order, only when the Kind declares one: declared orders first,
            // ascending, ties by id; the rest by id.
            order: z.number().finite().optional(),
            // How a write treats a key the Kind does not declare, only when the Kind says.
            undeclaredFields: z.enum(KIND_UNDECLARED_FIELDS).optional(),
            // The Kind's deprecation policy, only when it declares one, with Core's problems in it.
            deprecated: z
              .object({
                fields: strings,
                values: z.record(z.string(), strings),
                links: strings,
                problems: z.array(warningSchema).optional(),
              })
              .strict()
              .optional(),
            claim: z
              .object({ ownerField: z.string().optional(), stateField: z.string().optional() })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(MODEL_MAX_CANDIDATES),
    relationships: z.array(
      z
        .object({
          id: z.string(),
          kind: z.enum(["outbound", "inbound-expectation"]),
          declaredBy: z.string(),
          path,
          label: z.string(),
          fromKind: z.string(),
          toKind: z.string(),
          fromId: z.string().nullable(),
          toId: z.string().nullable(),
          description: z.string().optional(),
        })
        .strict(),
    ),
    // Each Kind declaration that could not be read whole, as Core's registry reports it. The model
    // still answers the rest, so a broken declaration never hides the model needed to fix it.
    registryWarnings: z.array(warningSchema).max(MODEL_MAX_REGISTRY_WARNINGS),
    diagnostics: z.array(
      z
        .object({
          code: z.literal("KIND_OUTSIDE_SCOPE"),
          severity: z.literal("info"),
          relationshipId: z.string(),
          declaredBy: z.string(),
          path,
          endpoint: z.enum(["from", "to"]),
          kind: z.string(),
          message: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

/** The model's fields, in schema order. A graph answer carries the same fields. */
export const bundleModelFields = {
  okfVersion: modelEditionSchema,
  // The root `index.md`'s version, or null for a bundle that has none (read as OKF 0.1).
  rootVersion: versionSchema.nullable(),
  modelVersion: versionSchema,
  definitions: z
    .array(z.object({ documentId: documentIdSchema, version: versionSchema }).strict())
    .max(MODEL_MAX_CANDIDATES),
  model: domainModelSchema,
};

export const bundlesModelContract = defineContract({
  id: "bundles.model.v1",
  input: z.object({}).strict(),
  data: z.object(bundleModelFields).strict(),
  refusals: [
    "invalid_input",
    "backend_unavailable",
    "document_not_found",
    "validation_failed",
    "result_too_large",
    "cancelled",
    "deadline_exceeded",
    "internal_error",
  ],
  messages: { backend_unavailable: "The bundle backend is unavailable." },
  retryable: ["backend_unavailable", "deadline_exceeded"],
  maximumInputBytes: READ_INPUT_BYTES,
  maximumOutputBytes: MODEL_MAX_OUTPUT_BYTES,
});
