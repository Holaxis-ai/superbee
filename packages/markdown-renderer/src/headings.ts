export function headingSlug(text: string): string {
  return text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "")
    .replace(/[^\w\s-]/g, "").trim().toLowerCase().replace(/[-\s]+/g, "-");
}

/** The shell supplies occupied names. Counters are scoped to a single body. */
export function headingIds(reserved: Iterable<string> = [], reservedPrefix?: string) {
  const taken = new Set(reserved);
  const next = new Map<string, number>();
  return (text: string, position: number) => {
    const slug = headingSlug(text) || "section-" + position;
    const base = reservedPrefix && slug.startsWith(reservedPrefix) ? "section-" + slug : slug;
    let id = base;
    let n = next.get(base) ?? 2;
    while (taken.has(id)) id = base + "-" + n++;
    if (reservedPrefix && id.startsWith(reservedPrefix)) throw new Error("Reserved heading ID");
    taken.add(id);
    next.set(base, n);
    return id;
  };
}
