// File names and what each is, for every reader and both syncs to agree on.
import type { BundlePath } from "../src/paths.js";

export interface NameRow {
  readonly file: string;
  readonly kind: BundlePath["kind"];
  /** What a listing names it: a document's id, or a bad name without its `.md`. */
  readonly id?: string;
}

const ROWS: readonly (NameRow & { readonly posixOnly?: true })[] = [
  { file: "notes/plain.md", kind: "document", id: "notes/plain" },
  { file: "notes/x.md.md", kind: "document", id: "notes/x.md" },
  { file: "notes/caf\u00e9.md", kind: "document", id: "notes/caf\u00e9" },
  { file: "notes/dot..md", kind: "document", id: "notes/dot." },
  { file: "notes/space .md", kind: "document", id: "notes/space " },
  { file: "dir./in.md", kind: "document", id: "dir./in", posixOnly: true },
  { file: "notes/spec.md/part.md", kind: "bad_name", id: "notes/spec.md/part" },
  { file: "notes/a\\b.md", kind: "bad_name", id: "notes/a\\b", posixOnly: true },
  { file: "notes/a\nb.md", kind: "bad_name", id: "notes/a\nb", posixOnly: true },
  { file: "notes\\index.md", kind: "bad_name", id: "notes\\index", posixOnly: true },
  { file: "notes/index.md", kind: "reserved" },
  { file: "log.md", kind: "reserved" },
  { file: ".trash/old.md", kind: "hidden" },
  { file: "notes/.draft.md", kind: "hidden" },
  { file: "data/feed.json", kind: "other" },
  { file: "notes/LOUD.MD", kind: "other" },
];

/** The rows this host can hold as files. */
export const NAME_ROWS: readonly NameRow[] = ROWS.filter((row) => process.platform !== "win32" || !row.posixOnly);
export const DOCUMENT_ROWS = NAME_ROWS.filter((row) => row.kind === "document");
export const BAD_NAME_ROWS = NAME_ROWS.filter((row) => row.kind === "bad_name");
