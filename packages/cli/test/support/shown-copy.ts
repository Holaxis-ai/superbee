/** The name of the saved copy `sync --inspect` shows, from the command it prints for `take`. */
export async function shownCopy(
  runSync: (home: string, argv: string[]) => Promise<{ out: string; err?: Error }>,
  home: string,
  doc: string,
  dir: string,
): Promise<string> {
  const { out, err } = await runSync(home, ["--inspect", "--doc", doc, "--dir", dir, "--json"]);
  if (err) throw err;
  const command = (JSON.parse(out).help as string[]).find((line) => line.includes("--resolve take "))!;
  return /--copy (\S+)/.exec(command)![1]!;
}
