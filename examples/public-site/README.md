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

Open [the field guide](http://127.0.0.1:8000/). Follow **a gentle lift** to the heading
in *Picking pears*. Open **Harvest checklist** from the menu and inspect the Skill download.
Its links use the reserved example domain until you set your own origin.

## Choose your pages

Work from a fixed copy of your own OKF 0.2 or 0.3 bundle in place of `bundle/`.
Keep the source private. The build reads individual documents and does not lock the bundle
against concurrent edits.

Edit [site.json](site.json). Set the site title, the home document ID and the ordered list of
public pages. Use `group` to label sections in the menu. Each page uses the document's title
and full Markdown body. Include the targets of internal links explicitly. An unresolved page
or heading stops the build.

- Remove `capabilities` to omit the WebMCP tools and their search data.
- A Skill download requires a selected page, its ID in `skills` and your HTTPS `origin`.
  Its name must match the last part of the ID. Its description is public too.
  To leave the Skill out completely, remove its page, the `skills` list and `origin`.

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

After a successful build, replace the previous site with the complete `dist/` directory,
including hidden directories. Keep the bundle, preview and project files off the public host.
Use HTTPS, directory indexes and a host that serves JavaScript modules as JavaScript.
Check a nested page, a removed URL and `/.well-known/agent-skills/index.json` if offering Skills.
On Cloudflare, the included `404.html` prevents unknown URLs from
[falling back to the home page](https://developers.cloudflare.com/pages/configuration/serving-pages/).

[select.mjs](select.mjs) reads the edition and chosen IDs through Core.
[build.mjs](build.mjs) passes the public values to Publisher and writes its files.
This example creates a public directory. It does not upload the bundle or change access
to a restricted Site.
