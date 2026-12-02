/**
 * A generated bundle of linked documents for comparing link reads across changes: the same seed,
 * edition and size always write the same bytes. It mixes what link reads must agree on: relative,
 * absolute and reference-style links, links to documents that do not exist, self links, repeated
 * links, links across bundles (`okf://`, and a malformed `okf:`), untyped documents, documents with
 * no title, OKF 0.3 path fields, link text in several scripts, and ids whose code point and code
 * unit orders differ.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export type Edition = "0.1" | "0.2" | "0.3";

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FOLDERS = ["tasks", "people", "notes", "roadmap-items", "metrics"] as const;
const TYPES = ["Task", "Person", "Note", "Roadmap Item", "Metric"] as const;
const TEXTS = ["contains", "depends on", "owner", "Bob", "see also", "Ünïcödé", "关联", "𝒜 link", "contains "] as const;

/** The id of document `n`: mostly `folder/name-n`, a few with characters whose UTF-16 order differs
 * from their code point order. */
export function linkedId(n: number): string {
  const folder = FOLDERS[n % FOLDERS.length]!;
  if (n % 97 === 3) return `${folder}/～-${n}`;
  if (n % 89 === 5) return `${folder}/\u{1D49C}-${n}`;
  return `${folder}/d-${n}`;
}

/** The `.md` path of `id` relative to the document `from`. */
function relative(from: string, id: string): string {
  return path.posix.relative(path.posix.dirname(from), `${id}.md`);
}

/** Writes `documents` linked documents and the root `index.md` declaring `edition` under `root`. */
export async function writeLinkedBundle(root: string, edition: Edition, documents: number, seed = 1): Promise<string[]> {
  const next = random(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "index.md"), `---\nokf_version: "${edition}"\ntitle: Linked\n---\n# Linked\n`);
  for (const folder of FOLDERS) await mkdir(path.join(root, folder), { recursive: true });
  const ids = Array.from({ length: documents }, (_, n) => linkedId(n));
  const files: [string, string][] = [];
  for (const [n, id] of ids.entries()) {
    // A few hubs draw many links, so a relationship read pages.
    const target = () => (next() < 0.12 ? ids[Math.floor(next() * 3)]! : ids[Math.floor(next() * ids.length)]!);
    const lines: string[] = [];
    const count = 2 + Math.floor(next() * 6);
    for (let i = 0; i < count; i++) {
      const to = target();
      const text = pick(TEXTS);
      const roll = next();
      if (roll < 0.45) lines.push(`- [${text}](${relative(id, to)})`);
      else if (roll < 0.7) lines.push(`- [${text}](/${to}.md)`);
      else if (roll < 0.78) lines.push(`- [${text}](${relative(id, `ghost/missing-${Math.floor(next() * 50)}`)})`);
      else if (roll < 0.84) lines.push(`- [self ${text}](${relative(id, id)})`);
      else if (roll < 0.88) lines.push(`- [${text}](okf://other/${to}.md)`);
      else if (roll < 0.9) lines.push(`- [${text}](okf:${relative(id, to)})`);
      else if (roll < 0.93) lines.push(`- [[${to}]] and \`[code](${relative(id, to)})\``);
      else if (roll < 0.97) {
        // The same link twice, and the same target under other text.
        lines.push(`- [${text}](${relative(id, to)}) and [${text}](${relative(id, to)})`);
        lines.push(`- [other ${text}](${relative(id, to)})`);
      } else {
        lines.push(`- [${text}][ref-${i}]`, "", `[ref-${i}]: /${to}.md`, "");
      }
    }
    const typed = n % 11 !== 7;
    const titled = n % 13 !== 4;
    const front: string[] = [];
    if (typed) front.push(`type: ${TYPES[n % TYPES.length]}`);
    if (titled) front.push(`title: "Document ${n} ${pick(["", "  spaced  ", "Ünïcödé"])}"`);
    if (edition === "0.3" && n % 5 === 4) {
      front.push(`resource: /${target()}.md`);
      front.push(`sources: [{ resource: ${relative(id, target())} }]`);
      if (n % 3 === 0) front.push("status: deprecated", `superseded_by: /${target()}.md`);
    }
    const text = `---\n${front.join("\n")}\n---\n# Document ${n}\n\n${lines.join("\n")}\n`;
    files.push([path.join(root, `${id}.md`), text]);
  }
  for (let start = 0; start < files.length; start += 64)
    await Promise.all(files.slice(start, start + 64).map(([file, text]) => writeFile(file, text)));
  return ids;
}
