import assert from "node:assert/strict"
import { test } from "node:test"
import {
  assetUrls,
  clampTitle,
  computeSiblingOrder,
  contentCoverage,
  contentTypeFor,
  convertDetailsSummary,
  countAssets,
  externalUrls,
  fileNameFromUrl,
  hasDrifted,
  oneLine,
  rewriteInternalLinks,
  structuralCounts,
  wordTokens,
} from "./transform.js"

const DOC_HOST = "docmost.example.com"

test("assetUrls finds and dedupes Docmost file links", () => {
  const md =
    "![a](/api/files/abc-123/x.png) and again ![b](/api/files/abc-123/x.png) and [pdf](/api/files/def-456/y.pdf)"
  const urls = assetUrls(md)
  assert.equal(urls.length, 2)
  assert.ok(urls.includes("/api/files/abc-123/x.png"))
  assert.ok(urls.includes("/api/files/def-456/y.pdf"))
  assert.equal(countAssets(md), 2)
})

test("assetUrls ignores non-file links", () => {
  assert.equal(countAssets("[x](https://example.com) and [y](#anchor)"), 0)
})

test("fileNameFromUrl decodes the trailing path", () => {
  assert.equal(fileNameFromUrl("/api/files/abc-123/My%20File.pdf"), "My File.pdf")
  assert.equal(fileNameFromUrl("/api/files/abc-123/sub.folder.name.png"), "sub.folder.name.png")
})

test("contentTypeFor maps known extensions and falls back", () => {
  assert.equal(contentTypeFor("x.png"), "image/png")
  assert.equal(contentTypeFor("x.PDF"), "application/pdf")
  assert.equal(contentTypeFor("x.unknownext"), "application/octet-stream")
})

test("computeSiblingOrder numbers siblings per parent in input order", () => {
  const items = [
    { key: "a", parentKey: null },
    { key: "b", parentKey: null },
    { key: "a1", parentKey: "a" },
    { key: "a2", parentKey: "a" },
    { key: "b1", parentKey: "b" },
  ]
  const order = computeSiblingOrder(items)
  assert.equal(order.get("a"), 0)
  assert.equal(order.get("b"), 1)
  assert.equal(order.get("a1"), 0)
  assert.equal(order.get("a2"), 1)
  assert.equal(order.get("b1"), 0)
})

test("rewriteInternalLinks resolves synthetic tokens", () => {
  const syn = new Map([["link-b", "/doc/b-123"]])
  const r = rewriteInternalLinks("See [B]({{link:link-b}}).", DOC_HOST, new Map(), syn)
  assert.equal(r.rewritten, 1)
  assert.equal(r.unresolved, 0)
  assert.ok(r.markdown.includes("/doc/b-123"))
})

test("rewriteInternalLinks counts unresolved synthetic tokens", () => {
  const r = rewriteInternalLinks("[x]({{link:missing}})", DOC_HOST, new Map(), new Map())
  assert.equal(r.unresolved, 1)
  assert.ok(r.markdown.includes("#unresolved"))
})

test("rewriteInternalLinks rewrites Docmost /p/<slug> links via slug map", () => {
  const slug = new Map([["abc123", "/doc/target-xyz"]])
  const md = `[page](https://${DOC_HOST}/s/general/p/abc123-some-title)`
  const r = rewriteInternalLinks(md, DOC_HOST, slug, new Map())
  assert.equal(r.rewritten, 1)
  assert.ok(r.markdown.includes("/doc/target-xyz"))
})

test("rewriteInternalLinks leaves external and attachment links untouched", () => {
  const md = "[ext](https://example.com/page) and ![img](/api/files/abc/x.png)"
  const r = rewriteInternalLinks(md, DOC_HOST, new Map(), new Map())
  assert.equal(r.rewritten, 0)
  assert.equal(r.unresolved, 0)
  assert.equal(r.markdown, md)
})

test("rewriteInternalLinks counts unresolved internal page links", () => {
  const md = `[page](https://${DOC_HOST}/s/general/p/unknownslug-title)`
  const r = rewriteInternalLinks(md, DOC_HOST, new Map(), new Map())
  assert.equal(r.unresolved, 1)
  assert.equal(r.markdown, md) // left as-is for a later run
})

test("wordTokens keeps link labels but drops urls", () => {
  const toks = wordTokens("See ![Alt Text](/api/files/abc/pic.png) and [Go](https://x.com/y)")
  assert.ok(toks.includes("alt"))
  assert.ok(toks.includes("text"))
  assert.ok(toks.includes("go"))
  assert.ok(!toks.includes("abc"))
  assert.ok(!toks.includes("https"))
})

test("contentCoverage is 1.0 when all source words survive a url rewrite", () => {
  const source = "# Title\n\nHello world ![pic](/api/files/abc/x.png)"
  const target = "# Title\n\nHello world ![pic](/api/attachments.redirect?id=zzz)"
  assert.equal(contentCoverage(source, target), 1)
})

test("contentCoverage drops when target is missing source words", () => {
  const cov = contentCoverage("alpha beta gamma delta", "alpha beta")
  assert.equal(cov, 0.5)
})

test("contentCoverage tolerates extra target content (gap notices)", () => {
  const cov = contentCoverage("alpha beta", "alpha beta plus a gap notice here")
  assert.equal(cov, 1)
})

test("hasDrifted detects changed timestamps and is conservative on missing ones", () => {
  assert.equal(hasDrifted("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"), true)
  assert.equal(hasDrifted("2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"), false)
  assert.equal(hasDrifted(undefined, "2026-02-01T00:00:00Z"), false)
  assert.equal(hasDrifted("2026-01-01T00:00:00Z", undefined), false)
})

test("convertDetailsSummary turns a collapsible block into a heading", () => {
  const input = "<details>\n<summary>🏥 Healthcare</summary>\n\n**Key:** body text\n\n</details>"
  const out = convertDetailsSummary(input)
  assert.ok(out.includes("### 🏥 Healthcare"))
  assert.ok(out.includes("**Key:** body text"))
  assert.ok(!/<\/?details>|<\/?summary>/.test(out))
})

test("convertDetailsSummary deepens heading level for nested blocks", () => {
  const input =
    "<details>\n<summary>Outer</summary>\n<details>\n<summary>Inner</summary>\nx\n</details>\n</details>"
  const out = convertDetailsSummary(input)
  assert.ok(out.includes("### Outer"))
  assert.ok(out.includes("#### Inner"))
  assert.ok(out.includes("x"))
})

test("convertDetailsSummary leaves tags inside code untouched", () => {
  const fenced = "```html\n<details>\n<summary>x</summary>\n</details>\n```"
  assert.equal(convertDetailsSummary(fenced), fenced)
  const inline = "use the `<summary>` tag here"
  assert.equal(convertDetailsSummary(inline), inline)
})

test("convertDetailsSummary is a no-op without collapsible tags", () => {
  const md = "# Title\n\nJust text with a < and > but no tags."
  assert.equal(convertDetailsSummary(md), md)
})

test("convertDetailsSummary preserves order and surrounding content", () => {
  const input =
    "# H\n\nintro\n\n<details>\n<summary>A</summary>\n\naaa\n\n</details>\n<details>\n<summary>B</summary>\n\nbbb\n\n</details>\n\noutro"
  const out = convertDetailsSummary(input)
  const iA = out.indexOf("### A")
  const iB = out.indexOf("### B")
  assert.ok(iA > 0 && iB > iA)
  assert.ok(out.startsWith("# H"))
  assert.ok(out.trimEnd().endsWith("outro"))
})

test("externalUrls collects external links but excludes docmost host and attachments", () => {
  const md =
    "[a](https://example.com/x) [b](https://docmost.example.com/s/g/p/abc) ![i](/api/files/z/y.png) plain https://foo.io/bar."
  const set = externalUrls(md, "docmost.example.com")
  assert.ok(set.has("https://example.com/x"))
  assert.ok(set.has("https://foo.io/bar")) // trailing dot stripped
  assert.ok(!set.has("https://docmost.example.com/s/g/p/abc"))
  assert.equal(set.size, 2)
})

test("structuralCounts counts code/tables/tasks/math/numbers/html", () => {
  const md =
    "```ts\nx\n```\n| a | b |\n| - | - |\n- [ ] t1\n- [x] t2\n$$E=1$$\nvalue 42 and 7\n<details><summary>s</summary>"
  const c = structuralCounts(md)
  assert.equal(c.codeFences, 2) // opening + closing fence lines
  assert.ok(c.tableRows >= 2)
  assert.equal(c.taskItems, 2)
  assert.equal(c.mathMarkers, 2)
  assert.ok(c.numbers >= 2)
  assert.ok(c.detailsTags >= 2)
})

test("assetUrls does not run across a markdown ](  boundary", () => {
  // label is itself a /api/files path (seen on a real page)
  const md = "[/api/files/01a0-aaaa/x.pdf](/api/files/01a0-bbbb/x.pdf)"
  const urls = assetUrls(md)
  assert.ok(urls.includes("/api/files/01a0-aaaa/x.pdf"))
  assert.ok(urls.includes("/api/files/01a0-bbbb/x.pdf"))
  for (const u of urls) assert.ok(!u.includes("]") && !u.includes("("))
})

test("clampTitle limits to 100 code points and keeps short titles", () => {
  assert.equal(clampTitle("short"), "short")
  const long = "x".repeat(130)
  assert.equal(clampTitle(long).length, 100)
  const emoji = `${"🧪".repeat(60)}`
  assert.equal([...clampTitle(emoji)].length, 60) // no mid-emoji cut, under limit
})

test("oneLine extracts the Outline upload size-limit message", () => {
  const err =
    'Error: Outline /api/attachments.create failed: 400 {"message":"Sorry, this file is too large – the maximum size is 976.56 KB"}'
  assert.equal(oneLine(err), "Outline upload rejected: maximum size is 976.56 KB")
})
