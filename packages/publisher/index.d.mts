// Every page, body and figure supplied here is public.
export type Digest = `sha256:${string}`;
export interface Figure {
  readonly title: string;
  readonly description: string;
  /** Exact digest of site-qualified static SVG. No remote URLs or file handles. */
  readonly svg: Digest;
}
export interface Page {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  /** Defaults to true. Unlisted pages remain public and discoverable. */
  readonly listed?: boolean;
  readonly group?: string;
  readonly skill?: { readonly type: "Skill"; readonly name: string; readonly description: string };
  readonly figures?: readonly Figure[];
}
export interface Publication {
  readonly title: string;
  readonly edition: "0.2" | "0.3";
  readonly pages: readonly Page[];
  readonly base?: string;
  /** Explicit public audience required for search and agent outputs. */
  readonly audience?: "public";
  /** Prepare static search buckets and reuse the emitted Markdown instead of loading every body. */
  readonly searchSource?: "indexed";
  readonly capabilities?: readonly ("webmcp" | "search")[];
  /** Ordered IDs of selected Skill pages. Requires a reviewed HTTPS origin. */
  readonly skills?: readonly string[];
  readonly origin?: string;
  /** Prepare section and incoming links for each page. Defaults to false. */
  readonly pageNavigation?: boolean;
  /** Put the listed directory on the home page or in each page's menu (default). */
  readonly contents?: "menu" | "home";
  readonly home?: string;
  readonly htmlDir?: string;
  readonly markdownDir?: string;
}
export interface PageLink {
  readonly id: string;
  readonly url: string;
  /** Escaped for HTML text, including the empty string for an absent group. */
  readonly titleHtml: string;
  readonly groupHtml: string;
}
export interface SectionLink {
  readonly id: string;
  readonly level: number;
  readonly url: string;
  readonly titleHtml: string;
}
export interface Backlink extends PageLink {
  /** Distinct section IDs this source references on the current page. */
  readonly fragments: readonly string[];
}
/** Trusted build code. Only the selected publication values are covered by the fingerprint. */
export type Layout = (input: {
  /** Null on the generated contents page when no explicit home was selected. */
  readonly page: PageLink | null;
  readonly navigation: readonly PageLink[];
  /** Both arrays are empty without pageNavigation or on the generated contents page. */
  readonly outline: readonly SectionLink[];
  readonly backlinks: readonly Backlink[];
  readonly isHome: boolean;
  /** Heading, optional Skill panel and rendered article with figures, or the contents list. */
  readonly contentHtml: string;
}) => { mainHtml: string; css?: string };
export declare function fingerprint(site: Publication): Digest;
/** Entire validated output keyed by paths relative to the deployment root. Throws on failure. */
export declare function build(
  site: Publication,
  reviewed: Digest,
  figures?: ReadonlyMap<Digest, Uint8Array>,
  layout?: Layout,
): ReadonlyMap<string, string>;

/** Same render as build, with a read-only projection for trusted static integrations. */
export declare function prepareSite(...args: Parameters<typeof build>): {
  readonly files: ReturnType<typeof build>;
  /** Throws on a page outside the reviewed selection or an invalid operation result. */
  readPage(id: string): {
    doc: {
      readonly id: string;
      readonly frontmatter: { readonly title: string; readonly url: string };
      readonly body: string;
    };
    version: Digest;
  };
};
