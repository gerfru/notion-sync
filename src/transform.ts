// Pure transform/mapping helpers shared by the migrator and covered by unit
// tests (no network, no side effects).

export const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  zip: "application/zip",
}

// Excludes ] [ ( as well, so a match never runs across a markdown "](" boundary
// (some pages use a /api/files/... path as the link *label*).
export const FILE_LINK_RE = /\/api\/files\/[A-Za-z0-9-]+\/[^\s)"'<>\][(]+/g
const SYNLINK_RE = /\{\{link:([^}]+)\}\}/g

// Outline enforces a 100-character document title limit. Clamp by code points
// (so multi-byte emojis are never cut mid-character).
export function clampTitle(title: string, max = 100): string {
  const chars = [...title]
  return chars.length <= max ? title : chars.slice(0, max).join("")
}

export function contentTypeFor(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
  return CONTENT_TYPES[ext] ?? "application/octet-stream"
}

export function fileNameFromUrl(url: string): string {
  return decodeURIComponent(url.split("/").slice(4).join("/")) || "file.bin"
}

// Distinct Docmost attachment urls referenced in a markdown body.
export function assetUrls(markdown: string): string[] {
  return [...new Set(markdown.match(FILE_LINK_RE) ?? [])]
}

export function countAssets(markdown: string): number {
  return assetUrls(markdown).length
}

// Assigns each item a 0-based index among its siblings, in input order.
// Input must already be parent-before-child with siblings in order.
export function computeSiblingOrder<T extends { key: string; parentKey: string | null }>(
  items: T[],
): Map<string, number> {
  const orderByKey = new Map<string, number>()
  const counter = new Map<string, number>()
  for (const it of items) {
    const pk = it.parentKey ?? "__root__"
    const n = counter.get(pk) ?? 0
    orderByKey.set(it.key, n)
    counter.set(pk, n + 1)
  }
  return orderByKey
}

// Rewrites internal references to their Outline document urls:
//  - synthetic {{link:<key>}} tokens
//  - Docmost page links (same host, or a path containing /p/<slugId>)
// Leaves external links and attachment links untouched; counts unresolved
// internal references.
export function rewriteInternalLinks(
  markdown: string,
  docHost: string,
  slugToUrl: Map<string, string>,
  synKeyToUrl: Map<string, string>,
): { markdown: string; rewritten: number; unresolved: number } {
  let rewritten = 0
  let unresolved = 0

  let out = markdown.replace(SYNLINK_RE, (_full, key) => {
    const url = synKeyToUrl.get(key)
    if (url) {
      rewritten++
      return url
    }
    unresolved++
    return "#unresolved"
  })

  out = out.replace(/\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (full, label, target) => {
    let isInternal = false
    if (/^https?:\/\//i.test(target)) {
      try {
        isInternal = new URL(target).host === docHost
      } catch {
        isInternal = false
      }
    } else if (target.startsWith("/")) {
      isInternal = /\/p\/|\/s\//.test(target) && !target.startsWith("/api/files/")
    }
    if (!isInternal) return full

    const slug = target.match(/\/p\/([A-Za-z0-9]+)/)?.[1]
    const url = slug ? slugToUrl.get(slug) : undefined
    if (url) {
      rewritten++
      return `[${label}](${url})`
    }
    unresolved++
    return full
  })

  return { markdown: out, rewritten, unresolved }
}

// Word/number tokens, lowercased, with link/image URLs stripped but their
// labels kept. Used for a reformatting-tolerant content-completeness check
// (Outline re-serializes markdown, so exact string equality is not reliable).
export function wordTokens(md: string): string[] {
  const text = md.replace(/!?\[([^\]]*)\]\([^)]*\)/g, " $1 ")
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

// Fraction of source word tokens that also appear in the target (0..1).
export function contentCoverage(source: string, target: string): number {
  const s = wordTokens(source)
  if (s.length === 0) return 1
  const t = new Set(wordTokens(target))
  let hit = 0
  for (const w of s) if (t.has(w)) hit++
  return hit / s.length
}

// True when a source page changed since it was migrated (drift). Treats missing
// timestamps conservatively as "no detectable change" (returns false).
export function hasDrifted(
  storedUpdatedAt: string | undefined,
  currentUpdatedAt: string | undefined,
): boolean {
  if (!storedUpdatedAt || !currentUpdatedAt) return false
  return storedUpdatedAt !== currentUpdatedAt
}

// Converts Docmost's <details>/<summary> collapsible blocks into Markdown
// headings (Outline 1.14.1 has no collapsible node creatable via the text API),
// removing the structural tags. <summary> text becomes a heading whose level
// reflects nesting depth (baseLevel for top-level, +1 per nesting, capped at 6).
// Content, emojis and order are preserved. Lines inside fenced code blocks are
// passed through untouched, and only lines that are *entirely* a tag are
// transformed, so tags used inside inline code are left alone too.
export function convertDetailsSummary(markdown: string, baseLevel = 3): string {
  if (!/<\/?(details|summary)\b/i.test(markdown)) return markdown

  let depth = 0
  let inFence = false
  const out: string[] = []
  for (const line of markdown.split("\n")) {
    const t = line.trim()
    if (/^(```|~~~)/.test(t)) {
      inFence = !inFence
      out.push(line)
      continue
    }
    if (inFence) {
      out.push(line)
      continue
    }
    if (/^<details\b[^>]*>$/i.test(t)) {
      depth++
      continue
    }
    if (/^<\/details>$/i.test(t)) {
      depth = Math.max(0, depth - 1)
      continue
    }
    const summary = t.match(/^<summary\b[^>]*>([\s\S]*?)<\/summary>$/i)
    if (summary) {
      const level = Math.min(6, baseLevel + Math.max(0, depth - 1))
      out.push(`${"#".repeat(level)} ${summary[1].trim()}`)
      continue
    }
    out.push(line)
  }
  return out.join("\n")
}

// External http(s) URLs (excluding the Docmost host and attachment links), as a
// set. External links pass through migration unchanged, so the source set must
// be a subset of the target set - a strong check against dropped links/URLs.
export function externalUrls(md: string, docHost: string): Set<string> {
  const set = new Set<string>()
  for (const m of md.matchAll(/https?:\/\/[^\s)\]"'<>]+/g)) {
    // Outline escapes some markdown chars in urls (e.g. ~ -> \~); normalize so
    // such cosmetic escaping is not seen as a dropped link.
    const u = m[0].replace(/\\/g, "").replace(/[.,;:]+$/, "")
    if (u.includes("/api/files/")) continue
    try {
      if (new URL(u).host === docHost) continue
    } catch {
      continue
    }
    set.add(u)
  }
  return set
}

// Raw counts of structure-bearing elements, for a reformatting-aware integrity
// comparison (token coverage alone does not prove structural integrity).
export function structuralCounts(md: string): {
  codeFences: number
  tableRows: number
  taskItems: number
  mathMarkers: number
  numbers: number
  detailsTags: number
} {
  // Count visible numbers only: strip link/image URLs first, otherwise the
  // attachment-url rewrite (which changes digits in the URL) looks like a loss.
  const noUrls = md.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  return {
    codeFences: (md.match(/^```/gm) ?? []).length,
    tableRows: (md.match(/^\s*\|.*\|\s*$/gm) ?? []).length,
    taskItems: (md.match(/^\s*[-*]\s+\[[ xX]\]/gm) ?? []).length,
    mathMarkers: (md.match(/\$\$/g) ?? []).length,
    numbers: (noUrls.match(/\d+/g) ?? []).length,
    detailsTags: (md.match(/<\/?(?:details|summary)\b/gi) ?? []).length,
  }
}

// Condenses an Outline error (esp. the upload size-limit message) to one line.
export function oneLine(s: string): string {
  const m = s.match(/maximum size is [^"]+/)
  if (m) return `Outline upload rejected: ${m[0]}`
  return s.replace(/\s+/g, " ").slice(0, 160)
}
