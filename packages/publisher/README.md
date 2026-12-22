# @superbee/publisher

This optional Node 22 library renders an explicit set of approved public page values. The build takes no bundle, provider or credentials. Use a static host with directory indexes and the configured base path. Site adapters own selection and figure qualification. Only supply reviewed static SVGs. Digest checks detect changes to approved inputs and are not authorization.

## Start from a bundle

Use Node.js 22.14 or newer. Copy one starter directory into a trusted working directory,
including its lockfile. Run `npm ci --ignore-scripts` and `npm run review`. Inspect every
file in `preview/` before following the starter's build instructions.

- [Field guide](https://github.com/Holaxis-ai/superbee/tree/main/examples/public-site) selects
  ordered pages by ID. Keep `package.json`, `package-lock.json`, `select.mjs`, `build.mjs`
  and `site.json` to use your own `bundle/`. Replace the sample review digest after review.
- [Documentation site](https://github.com/Holaxis-ai/superbee-plugins/tree/main/examples/documentation-site)
  uses the codebase-documentation recipe. Keep the same package files and scripts. Its
  records replace `site.json`. Write a guide, create a Documentation System, then a
  Documentation Section listing the guide under `documents`. Create a Documentation
  Publication with the guide as `home`, `Documentation Trigger` in `operational_types`,
  a `for system` link to the system and a `contains` link to the section.

For a new Node project using the directory helpers below, install the release below. This pin includes the `@superbee/publisher/node` entry point.

```sh
npm install --save-exact @superbee/publisher@0.4.12-pre.16
```

## Build in memory

```js
import { build, fingerprint } from '@superbee/publisher'
const site = {title:'Field guide',edition:'0.3',pages:[{id:'orchard',title:'Orchard',body:'Picking pears'}]}
const files = build(site, fingerprint(site)) // example only. Pin the reviewed digest independently.
```

Everything supplied is visible to readers, including unlisted pages, Markdown and machine-readable discovery files.

## Check the served bytes

Keep the exact
`files` from the in-memory build you reviewed and uploaded. A regenerated map can differ
even with the same input fingerprint, for example after a layout change.

```js
import { verifySite } from "@superbee/publisher/verify";

const receipt = await verifySite("https://guide.example", files, { base: site.base });
if (!receipt.ok) {
  console.error(receipt.results.filter((row) => row.outcome !== "match"));
  process.exitCode = 1;
}
```

Choose a trusted origin yourself. Supply the same base path as the build (default `/`).
Node sends one anonymous GET per file, using a directory URL for each `index.html`.
Verification runs up to eight requests at once and reports every file in build order.
Set `concurrency` to an integer from 1 to 8 in the options. Use 1 for a host
that requires serial requests or when verifying large files with little memory.
HTTPS is required except on loopback. Redirects fail the comparison. Each response has
a 15-second timeout (set `timeoutMs` to change it) and a decoded byte limit equal to
the expected byte count. Use strings for UTF-8 text and Uint8Array for raw files. Results include status, size and SHA-256 where available.
A limit failure distinguishes advertised length from observed overflow.

A pass covers only the supplied routes and their bytes. Check content types, browser
behavior, access policy and removal of withdrawn routes separately. Adapters with their
own route inventories can use `createOriginProbe(origin)` and call `get(route, maxBytes)`
or `head(route)`. Keep raw responses and headers private.

## Write a site with Node

Use a trusted working directory. Run these steps separately with your selected pages.

```js
import { previewSite, writeSite } from "@superbee/publisher/node";

// Review the files locally, then record the printed digest outside the output.
const preview = await previewSite(site, "preview");
console.log(preview.digest);

// In a later build, read the approved digest from your review record.
await writeSite(site, "dist", reviewedDigest);
```

Both functions accept an optional map of qualified figures, like `build`. They return
`{ directory, fileCount, digest }` and require a new directory under an existing parent.
Validation finishes before the first write. A filesystem failure can leave incomplete output.
Only deploy a successful build. Site code owns approval storage, host files and deployment.

## Choose where Contents appears

By default each page has a Contents menu with every listed page. For larger sites set
`contents: "home"` before review. The reader puts one directory on the home page and
links to it from the top of each article. This saves space at the cost of a trip to
the home page. The links work without JavaScript and preserve the configured base path.

An explicit home keeps its article followed by the directory at both its normal URL and
the site root. With no explicit home the generated directory serves as the home page.
Custom layouts should retain the home page's `contentHtml`, which includes the destination
for Contents. To restore the per-page menu use `contents: "menu"` or omit the field.
Changing placement requires a fresh review. Both modes publish the same selected pages,
including unlisted pages.

## Customize a page layout

The field guide uses the default layout. Supply the same trusted function to preview and build. The third
argument to `previewSite` and fourth to `writeSite` here leave the figure map empty.

```js
function layout({ page, isHome, navigation, contentHtml }) {
  if (!isHome || !page) return { mainHtml: contentHtml };
  const cards = navigation
    .filter(link => link.id !== page.id)
    .map(link => `<a href="${link.url}">${link.titleHtml}</a>`);
  return { mainHtml: contentHtml + `<section>${cards.join("")}</section>` };
}

const preview = await previewSite(site, "preview", undefined, layout);
// After reviewing the preview and recording the digest separately
await writeSite(site, "dist", reviewedDigest, undefined, layout);
```

`build(site, reviewedDigest, figures, layout)` uses the same synchronous function.
Publisher supplies the heading, Skill panel when applicable, figures and article in
`contentHtml`. With no explicit home, the generated contents page has `page: null`
and includes the directory in `contentHtml`. Navigation follows listed pages in order.
Each link has an ID, a resolved URL and `titleHtml` and `groupHtml` escaped for HTML text.

Return trusted HTML for the inside of `<main>` and optionally `css` to replace the
stylesheet. Publisher supplies navigation, footer, Markdown and enabled agent outputs.
Keep layout code and styles under review with the site. The fingerprint covers selected
publication inputs only. Never execute layout code from a document or insert unescaped
values into markup.

## Navigate a page

Set `pageNavigation: true` on the publication before review. The default reader
adds an **On this page** outline above the article and a **Linked from** list below it.
Empty lists stay hidden. Both work without JavaScript or search.

The outline links to the actual rendered headings, including repeated headings.
Incoming links list each referring page once, in publication order. They come from
resolved Markdown links in listed pages. A page never lists itself as a source.
Unlisted pages remain public and can still have their own outline and incoming links.

Custom layouts place these links themselves. With page navigation enabled, the
layout receives two read-only arrays in addition to `contentHtml`.

- `outline` entries carry the heading `id`, published `level`, local `url` and escaped
  `titleHtml`. Headings with no label keep their anchor and are omitted here.
- `backlinks` entries have the same fields as page links plus `fragments`, the
  distinct section IDs the source references on this page. Use the source `url`
  to return to the referring page.

Both arrays are empty on the generated contents page or when the option is off.

## Let readers search

Set `audience: "public"` and
`capabilities: ["search"]` before reviewing the site. Use `["search", "webmcp"]` to
also offer the browser tools below. Either option includes unlisted pages.
Omit `"search"` to leave the reader unchanged.

Readers can submit a few words to see up to ten hits with plain-text excerpts.
Excerpts show headings and link labels as text. A link destination stays
visible if it contains a match missing from the label. To preserve code
examples, the reader keeps the original Markdown from the first possible
code marker onward. The form marks partial matches. The browser runs each query locally.
By default, the first search or tool call downloads the Operations module and
a digest-checked copy of all published page text. Both use one Core index
on the current page.
Use this on small sites, serve the whole output (including `_agents/`) over HTTPS
or loopback, and allow same-origin scripts and data. HTML links still work
with scripts disabled. No WebMCP support is required to use the form.

### Prebuild search for a large public site

Set `searchSource: "indexed"` on the site before review. This option works
with search, WebMCP or both. Use `contents: "home"` to avoid repeating the
full directory on every page. For example, given approved page values:

```js
const site = {
  title: "Archive", edition: "0.3", audience: "public", pages,
  contents: "home", capabilities: ["search", "webmcp"], searchSource: "indexed"
};
```

Publisher prepares the index at build time. A direct read fetches a directory
bucket and the page. A search fetches metadata, term buckets and the Markdown
of the selected hits. Core still ranks and excerpts the results. The host can
observe the requested buckets and pages, even though the browser sends no
query string. Keep the default for small sites or when a single download
and fast repeated searches matter more than first-use time and memory.

Deploy the whole tree together. Serve Markdown unchanged at its original
path, allow revalidation and send ETags if possible. Reserve immutable caching
for content-addressed assets. A missing or changed file can interrupt an old
tab. Reload to pick up the new release. If the browser's text normalization
differs from the build, search refuses to mix the two. Direct reads still work.
Check request latency, published file count and storage on your own host.

## Declare agent access

The static profile accepts the fields below alongside the existing selected pages. This is a publisher input. A restricted Superbee Site still uses its own authenticated builder. A request for Ask or a restricted audience fails here.

```js
const guide = {
  title: "Orchard", edition: "0.3", audience: "public",
  capabilities: ["webmcp"],
  skills: ["skills/plan-a-visit"], origin: "https://orchard.example",
  pages: [
    { id: "hours", title: "Hours", body: "## Sunday\n\nOpen at noon." },
    {
      id: "skills/plan-a-visit", title: "Plan a visit",
      skill: { type: "Skill", name: "plan-a-visit", description: "Plan a visit around opening hours." },
      body: "Check [the schedule](../hours.md#sunday) before recommending a time."
    }
  ]
}
```

Use reviewed Skill frontmatter for the three skill fields and the approved checklist as the page body. Omit skills and origin for ordinary pages. Each selected Skill gets a preview, a download and a digest in the discovery index under .well-known/agent-skills/. Check your static host serves that directory. A download requires explicit installation. Review authored prose, code samples and external links as well as the destination origin. A linked website can change after installation.

WebMCP adds search_documents and read_document. They share the reader’s choice of search source. Never serve a raw bundle or assume an unlisted page is private. Serve JavaScript modules as JavaScript over HTTPS or loopback. Allow same-origin scripts and data reads in your host policy. Keep the ordinary HTML, Markdown and discovery files usable when the browser supplies no agent.

The WebMCP build includes `_agents/NOTICE.txt`. Deploy the whole output, including this file and the hash-named assets. Only enabled sites load the registration script. The first tool invocation downloads all selected public text and the operation runtime. Use compression on scripts and JSON. Browser adapters can import resolveWebMcpHost, registerLocalTools and registerForwardedTools from `@superbee/publisher/webmcp` without loading the renderer.

## Help agents find pages

Every HTML page points to the site's `llms.txt`. Each selected document also links to its
Markdown alternate. These links work without JavaScript. Unlisted pages are public too.

For a custom build, import the browser-safe writers directly from the source build
containing this entry point. Supply only reviewed public resources.

```js
import { renderLlmsTxtV1, renderAgentDiscoveryLinksV1 } from "@superbee/publisher/discovery";

const directory = {
  title: "Field guide",
  summary: "Plan an orchard visit.",
  sections: [
    { title: "Guides", items: [{ title: "Picking pears", url: "/text/pears.md" }] },
    { title: "Notes", fullOnly: true, markdown: "Harvest starts in late summer." },
  ],
};
const indexBytes = renderLlmsTxtV1(directory);
const fullBytes = renderLlmsTxtV1(directory, { full: true });
const head = renderAgentDiscoveryLinksV1({ markdownHref: "/text/pears.md", llmsTxtHref: "/llms.txt" });
```

Write the returned UTF-8 bytes to `llms.txt` and optionally `llms-full.txt`.
Choose HTTPS URLs or paths relative to the site root. For a directory whose public
base is unknown, pass `{ relativePaths: true }` to `renderLlmsTxtV1` and use
explicit `./` links such as `./assets/pears.md`. Review any supplied section
Markdown separately, including its inline links. The helper does not resolve them.

### Give a static integration a reviewed page (source build)

Use `prepareSite` in place of `build` when a trusted build script also needs a
read-only document, for example to feed a registered View. Both functions accept
the same arguments and render once.

```js
import { prepareSite } from "@superbee/publisher";

const { files, readPage } = prepareSite(site, reviewed);
const { doc, version } = readPage("guide/start");
```

The page contains just its ID, public title and URL, and final Markdown.
Its version matches the search and WebMCP read. Unlisted pages are public.
The lookup rejects IDs outside the selection. Pass only intended rows into
a View. Its entry approval, sandbox and serving policy are separate requirements.
