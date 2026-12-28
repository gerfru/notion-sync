import "dotenv/config"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { DocmostClient, type DocmostSidebarPage } from "./docmost-client.js"
import { OutlineClient } from "./outline-client.js"

// Phase 1b: read-only inventory of Docmost (source) and Outline (target).
// Writes inventory-report.json (full, local only) and inventory-summary.md
// (compact). Never writes to either system. No full page contents are emitted
// to stdout; only aggregate counts and a few sample link targets are recorded.

const JSON_OUT = path.resolve("./inventory-report.json")
const MD_OUT = path.resolve("./inventory-summary.md")

const FILE_LINK_RE = /\/api\/files\/[A-Za-z0-9-]+\/[^\s)"'<>]+/g
const MD_LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic|ico|tiff?)$/i

interface PageStat {
  id: string
  slugId?: string
  depth: number
  contentBytes: number
  historyCount: number
  commentCount: number
  isLocked: boolean
  hasRestriction: boolean
  canEdit: boolean
}

interface AssetRef {
  url: string
  isImage: boolean
  size: number | null
}

function round(n: number): number {
  return Math.round(n * 100) / 100
}

async function inventoryDocmost() {
  const client = new DocmostClient(requireEnv("DOCMOST_BASE_URL"))
  await client.login(requireEnv("DOCMOST_EMAIL"), requireEnv("DOCMOST_PASSWORD"))

  const workspace = await client.getWorkspaceInfo()
  const spacesRes = await client.listSpaces()

  const complexBlocks = { tables: 0, codeFences: 0, mermaid: 0, math: 0, htmlTags: 0, taskLists: 0 }
  const assetByUrl = new Map<string, AssetRef>()
  const internalLinks: { total: number; unresolved: number; sampleTargets: string[] } = {
    total: 0,
    unresolved: 0,
    sampleTargets: [],
  }
  const externalLinkCount = { count: 0 }
  const knownSlugIds = new Set<string>()
  const allPageStats: PageStat[] = []

  const spaces: Array<Record<string, unknown>> = []
  const docHost = new URL(requireEnv("DOCMOST_BASE_URL")).host

  for (const space of spacesRes.items) {
    process.stderr.write(`\n[docmost] space "${space.name}" - walking pages...\n`)
    const tree = await walkSpacePages(client, space.id)
    for (const p of tree) if (p.slugId) knownSlugIds.add(p.slugId)

    let maxDepth = 0
    let restrictedPages = 0
    for (const node of tree) {
      maxDepth = Math.max(maxDepth, node.depth)
      const info = await client.getPageInfo({ pageId: node.id })
      const content = typeof info.content === "string" ? info.content : ""
      const bytes = Buffer.byteLength(content, "utf8")

      scanComplexBlocks(content, complexBlocks)
      collectAssets(content, assetByUrl)
      collectLinks(content, docHost, knownSlugIds, internalLinks, externalLinkCount)

      const [historyCount, commentCount] = await Promise.all([
        countPaged((cursor) => client.listPageHistory({ pageId: node.id, cursor })),
        countPaged((cursor) => client.listComments({ pageId: node.id, cursor })),
      ])

      // Every page carries a permissions object {canEdit, hasRestriction};
      // only hasRestriction === true means a custom/restricted ACL on the page.
      const hasRestriction = Boolean((info.permissions as { hasRestriction?: boolean })?.hasRestriction)
      if (hasRestriction || info.isLocked) restrictedPages++

      allPageStats.push({
        id: node.id,
        slugId: node.slugId,
        depth: node.depth,
        contentBytes: bytes,
        historyCount,
        commentCount,
        isLocked: Boolean(info.isLocked),
        hasRestriction,
        canEdit: node.canEdit !== false,
      })
      process.stderr.write(".")
    }

    spaces.push({
      name: space.name,
      slug: space.slug,
      visibility: space.visibility ?? null,
      defaultRole: space.defaultRole ?? null,
      memberCount: space.memberCount ?? null,
      isPersonal: space.isPersonal ?? null,
      pageCount: tree.length,
      maxDepth,
      restrictedPages,
    })
  }

  // Attachment sizes via read-only HEAD (no body download).
  process.stderr.write(`\n[docmost] sizing ${assetByUrl.size} distinct attachments...\n`)
  for (const asset of assetByUrl.values()) {
    asset.size = await client.headFileSize(asset.url)
  }

  const assets = [...assetByUrl.values()]
  const sized = assets.filter((a) => a.size != null) as Array<AssetRef & { size: number }>
  const totalBytes = sized.reduce((s, a) => s + a.size, 0)
  const largest = sized.reduce<(AssetRef & { size: number }) | null>(
    (m, a) => (!m || a.size > m.size ? a : m),
    null,
  )
  const contentTotal = allPageStats.reduce((s, p) => s + p.contentBytes, 0)
  const largestPage = allPageStats.reduce<PageStat | null>(
    (m, p) => (!m || p.contentBytes > m.contentBytes ? p : m),
    null,
  )

  return {
    version:
      "[Nicht verifiziert] Docmost exposes no version via any JSON API endpoint (health/version/headers checked); task states target context only",
    workspace: {
      name: workspace.name ?? null,
      plan: workspace.plan ?? null,
      trashRetentionDays: workspace.trashRetentionDays ?? null,
    },
    interfaces: {
      auth: "session cookie (email/password)",
      pagination: "cursor-based: request `cursor` param + response meta.nextCursor/hasNextPage",
      readEndpointsUsed: [
        "/api/workspace/info",
        "/api/spaces/",
        "/api/pages/sidebar-pages",
        "/api/pages/info (format=markdown)",
        "/api/pages/history",
        "/api/comments",
        "HEAD /api/files/:id/:name",
      ],
      noFileListingEndpoint: true,
    },
    spaceCount: spaces.length,
    spaces,
    totals: {
      pageCount: allPageStats.length,
      maxDepthOverall: Math.max(0, ...allPageStats.map((p) => p.depth)),
      contentTotalBytes: contentTotal,
      largestPageBytes: largestPage?.contentBytes ?? 0,
      pagesWithHistory: allPageStats.filter((p) => p.historyCount > 0).length,
      historyEntriesTotal: allPageStats.reduce((s, p) => s + p.historyCount, 0),
      pagesWithComments: allPageStats.filter((p) => p.commentCount > 0).length,
      commentsTotal: allPageStats.reduce((s, p) => s + p.commentCount, 0),
      restrictedPages: allPageStats.filter((p) => p.hasRestriction || p.isLocked).length,
      lockedPages: allPageStats.filter((p) => p.isLocked).length,
    },
    attachments: {
      distinctCount: assets.length,
      imageCount: assets.filter((a) => a.isImage).length,
      fileCount: assets.filter((a) => !a.isImage).length,
      sizedCount: sized.length,
      unsizedCount: assets.length - sized.length,
      totalBytes,
      totalMB: round(totalBytes / 1_000_000),
      largestBytes: largest?.size ?? 0,
      largestMB: round((largest?.size ?? 0) / 1_000_000),
    },
    links: {
      internalTotal: internalLinks.total,
      internalUnresolved: internalLinks.unresolved,
      internalSampleTargets: internalLinks.sampleTargets,
      externalTotal: externalLinkCount.count,
    },
    complexBlocks,
  }
}

async function walkSpacePages(client: DocmostClient, spaceId: string) {
  const out: Array<{ id: string; slugId?: string; depth: number; canEdit?: boolean }> = []

  async function level(parent: { spaceId?: string; pageId?: string }, depth: number) {
    let cursor: string | undefined
    for (;;) {
      const res = await client.listSidebarPages({ ...parent, cursor })
      for (const item of res.items as DocmostSidebarPage[]) {
        out.push({ id: item.id, slugId: item.slugId, depth, canEdit: item.canEdit })
        if (item.hasChildren) await level({ pageId: item.id }, depth + 1)
      }
      if (!res.meta?.hasNextPage || !res.meta.nextCursor) break
      cursor = res.meta.nextCursor
    }
  }

  await level({ spaceId }, 0)
  return out
}

async function countPaged(
  fetchPage: (
    cursor?: string,
  ) => Promise<{ items: unknown[]; meta: { hasNextPage: boolean; nextCursor: string | null } }>,
): Promise<number> {
  let total = 0
  let cursor: string | undefined
  for (;;) {
    const res = await fetchPage(cursor)
    total += res.items.length
    if (!res.meta?.hasNextPage || !res.meta.nextCursor) break
    cursor = res.meta.nextCursor
  }
  return total
}

function scanComplexBlocks(content: string, acc: Record<string, number>) {
  for (const line of content.split("\n")) {
    if (/^\s*\|?.*-{3,}.*\|/.test(line)) acc.tables++
    if (/^```/.test(line)) acc.codeFences++
    if (/^\s*[-*]\s+\[[ xX]\]/.test(line)) acc.taskLists++
  }
  if (/```mermaid/i.test(content)) acc.mermaid += (content.match(/```mermaid/gi) ?? []).length
  acc.math += (content.match(/\$\$/g) ?? []).length
  acc.htmlTags += (content.match(/<[a-zA-Z][^>]*>/g) ?? []).length
}

function collectAssets(content: string, acc: Map<string, AssetRef>) {
  for (const m of content.matchAll(FILE_LINK_RE)) {
    const url = m[0]
    if (!acc.has(url)) acc.set(url, { url, isImage: IMAGE_EXT.test(url), size: null })
  }
}

function collectLinks(
  content: string,
  docHost: string,
  knownSlugIds: Set<string>,
  internal: { total: number; unresolved: number; sampleTargets: string[] },
  external: { count: number },
) {
  for (const m of content.matchAll(MD_LINK_RE)) {
    const target = m[1]
    if (target.startsWith("/api/files/")) continue // attachment, counted separately
    if (target.startsWith("#")) continue // in-page anchor

    let isInternal = false
    if (/^https?:\/\//i.test(target)) {
      try {
        isInternal = new URL(target).host === docHost
      } catch {
        isInternal = false
      }
    } else if (target.startsWith("/") || !target.includes("://")) {
      isInternal = /\/p\/|\/s\//.test(target) || target.endsWith(".md")
    }

    if (!isInternal) {
      external.count++
      continue
    }
    internal.total++
    const resolved = [...knownSlugIds].some((s) => target.includes(s))
    if (!resolved) {
      internal.unresolved++
      if (internal.sampleTargets.length < 15 && !internal.sampleTargets.includes(target)) {
        internal.sampleTargets.push(target)
      }
    }
  }
}

async function inventoryOutline() {
  const baseUrl = requireEnv("OUTLINE_BASE_URL")
  const client = new OutlineClient(baseUrl, requireEnv("OUTLINE_API_KEY"))

  // Read-only scope probes. 403 = key not authorized for that resource.
  // 400 = authorized (scope passed) but needs a valid param. Both are read ops.
  const probeEndpoints: Array<{ method: string; body: unknown }> = [
    { method: "auth.info", body: {} },
    { method: "collections.list", body: { limit: 1 } },
    { method: "documents.list", body: { limit: 1 } },
    { method: "documents.search", body: { query: "a", limit: 1 } },
    { method: "collections.documents", body: {} },
    { method: "attachments.redirect", body: {} },
    { method: "users.info", body: {} },
    { method: "users.list", body: { limit: 1 } },
    { method: "fileOperations.list", body: { limit: 1 } },
    { method: "groups.list", body: { limit: 1 } },
    { method: "shares.list", body: { limit: 1 } },
  ]
  const scope: Record<string, { status: number; ok: boolean; authorized: boolean }> = {}
  let reachable = true
  for (const p of probeEndpoints) {
    try {
      const r = await client.probe(p.method, p.body)
      // scope passes unless explicitly 401/403; 400 = param validation after authz
      scope[p.method] = { status: r.status, ok: r.ok, authorized: r.status !== 401 && r.status !== 403 }
    } catch (err) {
      reachable = false
      scope[p.method] = { status: 0, ok: false, authorized: false }
      process.stderr.write(`\n[outline] ${p.method} unreachable: ${err}\n`)
    }
  }

  const collections = scope["collections.list"]?.authorized ? await client.listCollections() : null
  const documents = scope["documents.list"]?.authorized ? await client.listDocuments() : null

  // Scopes required by the planned migration (per Outline API docs).
  const requiredWriteScopes = ["collections.create", "documents.create", "attachments.create"]

  return {
    version: "1.14.1 (per task; not verifiable via API - auth.info is 403 for this key)",
    reachable,
    authentication: "Bearer API key (restricted)",
    rateLimitHeaders:
      "[Nicht verifiziert] none surfaced on observed read responses; Outline documents per-endpoint rate limits",
    sizeLimits: {
      jsonImport: "~1.5 GB (docs, JSON import between Outline instances)",
      documentTextLimit: "[Nicht verifiziert]",
    },
    readScopeObserved: scope,
    collections: {
      count: collections?.data.length ?? null,
      total: collections?.pagination.total ?? null,
    },
    documents: {
      count: documents?.data.length ?? null,
      total: documents?.pagination.total ?? null,
    },
    writeScopes: {
      required: requiredWriteScopes,
      status: "[Praktisch ungeprüft] Phase 1b performs no write tests; create permissions unverified",
    },
  }
}

function buildMarkdown(
  docmost: Awaited<ReturnType<typeof inventoryDocmost>>,
  outline: Awaited<ReturnType<typeof inventoryOutline>>,
): string {
  const d = docmost
  const o = outline
  const spacesTable = d.spaces
    .map(
      (s: any) =>
        `| ${s.name} | ${s.visibility ?? "?"} | ${s.defaultRole ?? "?"} | ${s.memberCount ?? "?"} | ${s.pageCount} | ${s.maxDepth} | ${s.restrictedPages} |`,
    )
    .join("\n")

  return `# Phase 1b - Inventur Docmost -> Outline

_Generiert: ${new Date().toISOString()} (read-only, keine Schreiboperationen)_

## Docmost (Quelle)

- Version: ${d.version}
- Workspace: ${d.workspace.name ?? "?"} / Plan: ${d.workspace.plan ?? "?"} / Papierkorb-Retention: ${d.workspace.trashRetentionDays ?? "?"} Tage
- Auth: ${d.interfaces.auth}
- Pagination: ${d.interfaces.pagination}
- Spaces: ${d.spaceCount}
- Seiten gesamt: ${d.totals.pageCount} | max. Tiefe: ${d.totals.maxDepthOverall}
- Inhalt gesamt: ${round(d.totals.contentTotalBytes / 1_000_000)} MB | größte Seite: ${round(d.totals.largestPageBytes / 1000)} KB
- Anhänge: ${d.attachments.distinctCount} (Bilder ${d.attachments.imageCount}, Dateien ${d.attachments.fileCount}) | Gesamt ${d.attachments.totalMB} MB | größte ${d.attachments.largestMB} MB${d.attachments.unsizedCount ? ` | ungesizte: ${d.attachments.unsizedCount}` : ""}
- Interne Links: ${d.links.internalTotal} (nicht auflösbar: ${d.links.internalUnresolved}) | externe Links: ${d.links.externalTotal}
- Versionen: ${d.totals.historyEntriesTotal} Einträge über ${d.totals.pagesWithHistory} Seiten
- Kommentare: ${d.totals.commentsTotal} über ${d.totals.pagesWithComments} Seiten
- Seiten mit abweichenden Rechten/gesperrt: ${d.totals.restrictedPages}
- Komplexe Blöcke: Tabellen ${d.complexBlocks.tables}, Code ${d.complexBlocks.codeFences}, Mermaid ${d.complexBlocks.mermaid}, Math ${d.complexBlocks.math}, HTML ${d.complexBlocks.htmlTags}, Task-Listen ${d.complexBlocks.taskLists}

| Space | Sichtbarkeit | Default-Rolle | Mitglieder | Seiten | Max-Tiefe | Restriktive Seiten |
|---|---|---|---|---|---|---|
${spacesTable}

## Outline (Ziel)

- Version: ${o.version}
- Erreichbar: ${o.reachable ? "ja" : "NEIN"} | Auth: ${o.authentication}
- Collections: ${o.collections.total ?? o.collections.count ?? "n/a"} | Dokumente: ${o.documents.total ?? o.documents.count ?? "n/a"}
- JSON-Import-Limit: ${o.sizeLimits.jsonImport}
- Rate Limits: ${o.rateLimitHeaders}
- Erforderliche Schreib-Scopes: ${o.writeScopes.required.join(", ")} — ${o.writeScopes.status}

### Beobachteter Lese-Scope des API-Keys

| Endpoint | HTTP | autorisiert |
|---|---|---|
${Object.entries(o.readScopeObserved)
  .map(([k, v]: any) => `| ${k} | ${v.status} | ${v.authorized ? "ja" : "NEIN (403/401)"} |`)
  .join("\n")}

> Vollständiger Bericht: inventory-report.json (nicht versioniert)
`
}

async function main() {
  process.stderr.write("[inventory] Docmost...\n")
  const docmost = await inventoryDocmost()
  process.stderr.write("\n[inventory] Outline...\n")
  const outline = await inventoryOutline()

  const report = { generatedAt: new Date().toISOString(), docmost, outline }
  await writeFile(JSON_OUT, JSON.stringify(report, null, 2), "utf8")
  await writeFile(MD_OUT, buildMarkdown(docmost, outline), "utf8")

  process.stderr.write(`\n[inventory] wrote ${path.basename(JSON_OUT)} + ${path.basename(MD_OUT)}\n`)
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
