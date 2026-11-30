import { InvalidInputError } from "./errors.js";
import type { ValidationWarning } from "./content-type.js";
import type { OkfEdition } from "./okf-authoring.js";
import type { ConceptId } from "./types.js";

/**
 * Typed strict-kind rejection for trusted consumers to translate at their own boundary. Its own
 * module so field actions can refuse with it without importing the mutation service.
 */
export class KindConformanceError extends InvalidInputError {
  readonly id: ConceptId;
  readonly governs: string;
  readonly violations: ValidationWarning[];
  readonly okfVersion?: OkfEdition;

  constructor(
    id: ConceptId,
    governs: string,
    violations: ValidationWarning[],
    okfVersion?: OkfEdition,
  ) {
    super(`'${id}' does not satisfy the '${governs}' kind: ${violations.map((warning) => warning.message).join("; ")}`);
    this.name = "KindConformanceError";
    this.id = id;
    this.governs = governs;
    this.violations = violations;
    this.okfVersion = okfVersion;
  }
}
