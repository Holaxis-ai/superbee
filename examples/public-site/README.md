# Publish a field guide

Turn a few documents from an OKF bundle into a static website. The example includes two
orchard guides, a downloadable Skill and a draft that stays out of the site. The HTML
pages work without JavaScript. Browsers with WebMCP can also search and read the pages.

## Try the example

Copy this folder to a private working directory. Use Node.js 22.14 or newer and npm.
The lockfile pins public prereleases of Core and Publisher. No Superbee account is required.

```sh
npm ci --ignore-scripts
npm run build
```

Serve only `dist/` at the root of a static host. For example, if Python 3 is installed, run

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist
```

Open [the field guide](http://127.0.0.1:8000/). Search for **firm** and open *Picking pears*.
Follow **Linked from** back to *Plan your visit*. Expand **On this page** and jump to
*In the orchard*. Open **Harvest checklist** from the menu and inspect the Skill download.
Its links use the reserved example domain until you set your own origin.

## Choose your pages

Work from a fixed copy of your own OKF 0.2 or 0.3 bundle in place of `bundle/`.
Keep the source private. [select.mjs](select.mjs) reads individual documents through Core
without locking the bundle. [build.mjs](build.mjs) passes the public values to Publisher
and writes local files. It never uploads the bundle or changes access to a restricted Site.

Edit [site.json](site.json). Set the site title, the home document ID and the ordered list of
public pages. Use `group` to label sections in the menu. Each page uses the document's title
and full Markdown body. Include the targets of internal links explicitly. An unresolved page
or heading stops the build.

- Set `pageNavigation` to `false` to hide the outline and backlinks.
- Remove `"search"` for no search box, or `"webmcp"` for no agent tools. Remove both
  to omit the shared search data.
- A Skill download requires a selected page, its ID in `skills` and your HTTPS `origin`.
  Set the real origin before review. The Skill name must match the last part of the ID.
  Its description is public too.
  To leave the Skill out completely, remove its page, the `skills` list and `origin`.

## Publish a larger collection

The small guide keeps its menu on every page and downloads the search data together.
For a larger collection, add these two fields to `site.json` and review the site again.

```json
{
  "contents": "home",
  "searchSource": "indexed"
}
```

**Contents** now links to one directory below the home article. It works without
JavaScript. Use `"contents": "menu"` to restore the full menu on each page.

With search or WebMCP enabled, Publisher builds an index so the browser can fetch
just the relevant parts and matching pages. Deploy the entire output together and
serve Markdown unchanged. If a browser has an older copy open during an update,
reload the page to pick up the new index. Omit `searchSource` for the small guide.

## Customize the layout

For a custom design, replace `const layout = undefined;` in `build.mjs` with
`import { layout } from "./layout.mjs";`. Export one trusted function from that local
file and keep it with your site. Preview, build and verification all use it. See the
[Publisher layout example](https://github.com/Holaxis-ai/superbee/tree/main/packages/publisher#customize-a-page-layout).
Review rendered pages after changing this code. The input digest only covers publication data.

## Review a change

1. Move any previous `preview/` aside. Run `npm run review` and serve `preview/` locally.
2. Inspect all outputs, including Markdown, search data, code examples and Skill links.
   Everything in the output is public. A page can contain sensitive prose even when its
   frontmatter stays private.
3. If satisfied, copy the printed `sha256:…` value into [reviewed.sha256](reviewed.sha256).
   This fingerprint detects changes to the selected values. It cannot authenticate a reviewer.
   Protect the digest, code and dependency lock through normal code review.
4. Move the previous `dist/` aside and run `npm run build`. Both commands require a fresh
   destination so a page removed from the selection cannot linger in the new site.

## Put the site online

Use a static host with HTTPS, directory indexes and support for JavaScript modules.

**Give each upload a fresh copy.** Deployment tools can write private project files into
the directory they receive. Keep `dist/` untouched. After the review and build above,
copy the whole directory, including `.well-known/`, and compare it with the reviewed
preview. On macOS or Linux, run this once per upload from the example folder.

```sh
upload=$(mktemp -d) &&
  cp -R dist "$upload/site" &&
  diff -qr preview "$upload/site" &&
  printf 'Upload only %s\n' "$upload/site"
```

Stop if the files differ or the command fails. Give the uploader only the printed
directory. Keep the bundle, preview and project files private. If the host shows an
upload manifest, check it for unexpected files before publishing. Replace the entire
previous site so files missing from the new build are removed.

## Check the live site

Run this from the same checkout with the same lockfile. It checks the reviewed digest,
rebuilds in memory and compares the pages, assets and downloads with the live site.
It sends up to eight requests at a time and never uploads files. For a host that
requires serial requests, pass `{ concurrency: 1 }` as the third argument to
`verifySite` in [build.mjs](build.mjs).

```sh
npm run verify -- https://guide.example
```

For a local check, serve `dist/` as above and use `http://127.0.0.1:8000`. A redirect,
changed file or missing route fails the check. The host handles `404.html` specially.
Check error pages and withdrawn URLs separately.

- Open a nested page directly, follow a heading link and open its Markdown version.
  Check that an unknown URL returns 404. On Cloudflare, the included `404.html`
  prevents [fallback to the home page](https://developers.cloudflare.com/pages/configuration/serving-pages/).
- If enabled, try WebMCP search and read in a compatible browser. For Skills, open
  `/.well-known/agent-skills/index.json`, follow the download URL and check its links.
- When withdrawing a page, test its old HTML and Markdown URLs on the same domain.
  Check search results, `llms.txt` and old `_agents/` data URLs too.
  If content still loads, check the host's cache and older deployments. Recheck
  from another network before relying on removal. Public copies can outlive the site.
