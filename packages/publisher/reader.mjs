import { renderAgentDiscoveryLinksV1 } from "./dist/discovery.js";
import { createElement as h } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";

const css = `
*{box-sizing:border-box}
body{margin:0 auto;max-width:57rem;padding:0 clamp(1.25rem,5vw,3rem) 3rem;background:#faf9f4;color:#162f40;font:clamp(1.08rem,1.45vw,1.19rem)/1.65 Georgia,serif;overflow-wrap:anywhere}
nav,footer,figcaption,.kicker{font:500 .9rem/1.45 system-ui,sans-serif}
a{color:#135875;text-underline-offset:.19em;text-decoration-thickness:1px}
a:hover,summary:hover{color:#a33e20}
nav,footer{display:flex;align-items:center;justify-content:space-between;gap:1rem;position:relative}
nav{border-bottom:1px solid #aab7b7;padding:1.15rem 0}
nav a,footer a{color:inherit;text-decoration:none}
nav>a{font-weight:650;letter-spacing:-.02em}
nav>a:before{content:"";display:inline-block;width:.66rem;height:.66rem;background:#b74928;margin-right:.65rem}
summary{cursor:pointer;padding:.5rem 0;list-style:none}
summary::-webkit-details-marker{display:none}
summary:after{content:" +";color:#ac4323;font-weight:700}
details[open] summary:after{content:" −"}
.panel{padding:1rem 1.4rem;background:#fffefa;max-height:70vh;overflow:auto;border:1px solid #c7cecc}
details .panel{position:absolute;right:0;top:100%;width:min(100%,24rem);box-shadow:0 16px 32px #18304015}
.panel a,.panel strong{display:block;padding:.42em 0}
.panel strong,.kicker{font-size:.74rem;letter-spacing:.12em;text-transform:uppercase;color:#9f3b1b;font-weight:650}
.panel strong{margin-top:.8em}
[aria-current=page]{text-decoration:underline}
.kicker{margin:clamp(1.8rem,5vw,3rem) 0 .65rem}
h1,h2,h3{font-weight:500;line-height:1.08;text-wrap:balance}
h1{font-size:clamp(2.55rem,5.9vw,4.2rem);letter-spacing:-.047em;margin:0 0 .45em}
h2,h3{margin:1.5em 0 .6em;letter-spacing:-.025em}
article{max-width:38em;margin:auto}
article>p:first-child{font-size:1.19em;line-height:1.5}
figure{margin:1.5rem 0 2rem}
figure img{display:block;width:100%;height:auto}
figcaption{font-size:.8rem;color:#536365;margin-top:.55rem}
blockquote{margin:1.5em 0;padding:0 1em;border-left:3px solid #b74928}
li{padding:.25em 0}li>p{margin:.25em 0}
pre{white-space:pre-wrap}
.doc-table-wrap{overflow:auto}
td,th{padding:.3rem .6rem;border-bottom:1px solid #cdd4d0;text-align:left}
footer{border-top:1px solid #aab7b7;margin-top:2.5rem;padding-top:1.1rem}
footer a:last-child{color:#135875;text-align:right;font-weight:600}
@media(max-width:37rem){nav{padding:.6rem 0}footer{flex-wrap:wrap}figure{margin-bottom:1.35rem}figcaption{font-size:.76rem}}
`;

const searchCss = `
[data-reader-search]{font:1rem/1.45 system-ui,sans-serif;margin-top:1.25rem}
[data-reader-search] :is(input,button){font:inherit;border:1px solid #9daeb5;border-radius:.35rem;padding:.4rem .65rem}
[data-reader-search] label{display:flex;align-items:center;gap:.5rem;flex:1;max-width:24rem}
[data-reader-search] input{min-width:0;flex:1}
[data-reader-search] fieldset{display:flex;gap:.5rem;margin:0;padding:0;border:0;min-width:0}
[data-reader-search] button{color:white;background:#135875;cursor:pointer}
[data-reader-search] :is(li,div:not(:empty)){margin-top:.7rem}
[data-reader-search] ol:empty{display:none}
`;

const searchForm = `<form data-reader-search role="search" hidden>
<fieldset><label>Search pages <input type="search" required></label><button>Search</button></fieldset>
<div role="status"></div><ol></ol></form>`;

const pageNavigationCss = `
.page-links{font:1rem/1.5 system-ui,sans-serif;margin:1.5rem 0 2rem;padding-left:1rem;border-left:2px solid #b74928}
.page-links summary,.page-links strong{font-weight:600}
.page-links ul{margin:.35rem 0 0;list-style:none;padding:0}
.page-links li{padding:.15rem 0}
.page-links li[data-subsection]{padding-left:1.1rem}
article :target{scroll-margin-top:1rem;text-decoration:underline #b74928 2px;text-underline-offset:.2em}
`;

// Share rendered entries. Pages linking to the home directory only need the next pointer.
export function contentsMenu(visible) {
  const positions = new Map();
  let directory = '<div class="panel">';
  let group;
  for (const [i, page] of visible.entries()) {
    if (page.group && page.group !== group) directory += html(h("strong", null, page.group));
    group = page.group;
    const start = directory.length;
    directory += html(h("a", { href: page.url }, page.title));
    positions.set(page, { start, end: directory.length, next: visible[i + 1] });
  }
  directory += "</div>";
  return (page, includeList) => {
    const position = positions.get(page);
    if (!includeList) return { next: position ? position.next : visible[0] };
    if (!position) return { list: directory, next: visible[0] };
    const { start, end, next } = position;
    const current = html(h("a", { href: page.url, "aria-current": "page" }, page.title));
    return { list: directory.slice(0, start) + current + directory.slice(end), next };
  };
}

function linkList(links) {
  const level = links.reduce((min, link) => Math.min(min, link.level ?? 6), 6);
  const items = links.map(({ level: depth, url, titleHtml }) =>
    `<li${depth > level ? " data-subsection" : ""}><a href="${url}">${titleHtml}</a></li>`,
  );
  return "<ul>" + items.join("") + "</ul>";
}

export function shell({
  base, title, menu, homeContents, isHome, row, content, script, search, layout, context, outline, backlinks,
}) {
  const { list, next } = menu(row, !homeContents || isHome);
  // A slash cannot occur in a generated Markdown heading ID.
  const contents = homeContents
    ? html(h("span", null, h("a", { href: base + "#contents/" }, "Contents")))
    : "<details><summary>Contents</summary>" + list + "</details>";
  const top = '<nav aria-label="Pages">' + html(h("a", { href: base }, title)) +
    (row ? contents : "") + "</nav>";
  let directory = row ? "" : list;
  if (homeContents && isHome) {
    directory = '<section id="contents/" aria-label="Contents" tabindex="-1">' +
      (row ? "<h2>Contents</h2>" : "") + list + "</section>";
  }
  const sections = !layout && outline.length
    ? '<details class="page-links"><summary>On this page</summary>' + linkList(outline) + "</details>"
    : "";
  const incoming = !layout && backlinks.length
    ? '<aside class="page-links" aria-label="Linked from"><strong>Linked from</strong>' + linkList(backlinks) + "</aside>"
    : "";
  const contentHtml =
    html(h("h1", null, row?.title ?? title)) +
    (row?.skill
      ? html(
          h(
            "div",
            { className: "panel" },
            h("strong", null, row.skill.name),
            row.skill.description,
            h("a", { href: row.skill.download, download: "SKILL.md" }, "Download SKILL.md"),
          ),
        )
      : "") +
    sections + (row ? content : "") + incoming + directory;
  const { mainHtml, css: style = css } = layout
    ? layout({ ...context, outline, backlinks, contentHtml })
    : {
        mainHtml:
          html(
            h(
              "p",
              { className: "kicker" },
              row?.group ?? (row?.skill ? "Agent skill" : row ? "" : "Contents"),
            ),
          ) + contentHtml,
      };
  if (typeof mainHtml !== "string" || typeof style !== "string")
    throw Error("Expected a synchronous layout returning mainHtml and optional css");
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
    html(row?.title ?? title) +
    "</title>" +
    renderAgentDiscoveryLinksV1({ markdownHref: row?.md, llmsTxtHref: base + "llms.txt" }) +
    (script ? html(h("script", { type: "module", src: script })) : "") +
    "<style>" +
    style +
    (search && style === css ? searchCss : "") +
    (sections || incoming ? pageNavigationCss : "") +
    "</style><body>" +
    top +
    (search ? searchForm : "") +
    "<main>" +
    mainHtml +
    "</main>" +
    (row
      ? html(
          h(
            "footer",
            null,
            h("a", { href: row.md }, "Markdown"),
            next
              ? h("a", { href: next.url, rel: "next" }, next.title + " →")
              : h("a", { href: base }, "↑ Home"),
          ),
        )
      : "") +
    "</body></html>"
  );
}
