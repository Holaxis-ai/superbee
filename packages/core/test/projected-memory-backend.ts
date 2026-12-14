import { MemoryBackend } from "../src/memory-backend.js";
import type { HeadResult, QueryFilter } from "../src/types.js";

export class OverReturningBackend extends MemoryBackend {
  /** A deliberately lawless push-down: ignores the filter entirely (maximal over-return). */
  async queryHeads(_filter?: QueryFilter): Promise<HeadResult[]> {
    const ids = await this.list();
    const reads = await this.readMany(ids);
    return reads.map((r) => ({ id: r.doc.id, frontmatter: r.doc.frontmatter, version: r.version }));
  }
}
