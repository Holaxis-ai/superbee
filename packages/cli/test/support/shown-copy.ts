/** The name of the saved copy in what `sync --inspect --json` printed, from its `take` command. */
export function copyNamedIn(inspected: string): string {
  const command = (JSON.parse(inspected).help as string[]).find((line) => line.includes("--resolve take "))!;
  return /--copy (\S+)/.exec(command)![1]!;
}

/** The name of the saved copy that `sync --inspect` shows now. */
export async function shownCopy(
  runSync: (home: string, argv: string[]) => Promise<{ out: string; err?: Error }>,
  home: string,
  doc: string,
  dir: string,
): Promise<string> {
  const { out, err } = await runSync(home, ["--inspect", "--doc", doc, "--dir", dir, "--json"]);
  if (err) throw err;
  return copyNamedIn(out);
}
