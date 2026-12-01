/** Schemas several read operations share: bounded strings, the bundle section filter, and the
 * refusal lists reads give. No engine code: a browser client imports these through the contracts. */
import { z } from "zod";
import { BUNDLE_ID_PATTERN, BUNDLE_SECTIONS, isBundleId } from "./contract-rules.js";

const encoder = new TextEncoder();

/** A string of at most `max` UTF-8 bytes, non-empty unless `empty`. */
export const boundedString = (max: number, empty = false) =>
  z.string().refine((value) => (empty || value.length > 0) && encoder.encode(value).byteLength <= max);

/** A portable bundle id (Core's `isHostedBundleId`). The pattern is what JSON Schema advertises;
 * the length bound is the rule's too. */
export const bundleIdSchema = z.string().regex(BUNDLE_ID_PATTERN).refine(isBundleId);

/** A section of the bundle (Core's `BUNDLE_SECTIONS`, decided by Core's `sectionOf`). It only
 * narrows what a listing returns; every record stays readable by id. */
export const optionalSection = z
  .enum(BUNDLE_SECTIONS)
  .describe(
    "Only records in this section of the bundle: documents (people's content), conventions (Kind definitions and references), views, or superbee (Superbee's own records). Omit for every record.",
  )
  .optional();

/** The refusals a read over the store gives: the runner's, and Core's read errors. */
export const STORE_READ_REFUSALS = [
  "invalid_input",
  "document_not_found",
  "validation_failed",
  "result_too_large",
  "cancelled",
  "deadline_exceeded",
  "internal_error",
] as const;

/** Every read's bound on its input, in UTF-8 bytes of canonical JSON. */
export const READ_INPUT_BYTES = 64 * 1024;
