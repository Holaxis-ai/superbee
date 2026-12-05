import { MalformedDocumentError } from "./frontmatter-contract.js";
import { resolveOkfEdition } from "./okf-authoring.js";
import { okfVersionOfRootIndex } from "./portable-frontmatter.js";

/**
 * A document write or delete refused at storage because the bundle root no longer declares the
 * edition whose rules prepared it. Nothing was written. Running the command again reads the edition
 * the root declares now.
 */
export class BundleEditionChanged extends Error {
  readonly written = false;
  /** The edition the write was prepared under. */
  readonly expected: string;
  /** The edition the root declares at the write, or `null` when its frontmatter does not parse. */
  readonly actual: string | null;

  constructor(expected: string, actual: string | null) {
    super("The bundle edition changed. Retry against its current declaration.");
    this.name = "BundleEditionChanged";
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Refuses with {@link BundleEditionChanged} unless the root `index.md` content (absent: `null` or
 * `undefined`) declares `expected`, read as `readBundleEdition` reads it. A backend calls this inside
 * the critical section its write already holds, so no other writer can change the root between this
 * read and the write. `expected` absent: no check.
 */
export function assertRootDeclaresEdition(root: string | null | undefined, expected: string | undefined): void {
  if (expected === undefined) return;
  let actual: string | null;
  try {
    actual = resolveOkfEdition(root == null ? undefined : okfVersionOfRootIndex(root));
  } catch (error) {
    if (!(error instanceof MalformedDocumentError)) throw error;
    actual = null;
  }
  if (actual !== expected) throw new BundleEditionChanged(expected, actual);
}
