import "dotenv/config"
import { createHash } from "node:crypto"
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DocmostClient } from "./docmost-client.js"
import { walkSpaceTree } from "./docmost-tree.js"
import { FILE_LINK_RE } from "./transform.js"

// Phase 2, step 1: read-only archive of all accessible Docmost source data,
// stored OUTSIDE the repository with restrictive permissions. Captures
// Markdown + ProseMirror JSON + metadata + version-history content +
// attachment bytes with real sizes and SHA-256 checksums. Never writes to
// Docmost. Resumable: existing files are skipped.

interface AttachmentRecord {
  url: string
  fileId: string
  fileName: string
  localPath: string
  size: number | null
  sha256: string | null
  referencedByPages: string[]
}

interface PageRecord {
  id: string
  slugId?: string
  title: string
  parentPageId: string | null
  position: string
  depth: number
  creatorId?: string
  lastUpdatedById?: string
  createdAt?: string
  updatedAt?: string
  permissions?: unknown
  markdownBytes: number
  historyAvailable: number
  historyExported: number
  historyGaps: string[]
  externalLinks: number
  internalLinks: number
  assetRefs: string[]
}

async function main() {
  const execute = !process.argv.includes("--dry-run")
  const client = new DocmostClient(requireEnv("DOCMOST_BASE_URL"))
  await client.login(requireEnv("DOCMOST_EMAIL"), requireEnv("DOCMOST_PASSWORD"))

  const root = resolveArchiveRoot()
  await mkdir(root, { recursive: true })
  await chmod(root, 0o700)
  for (const sub of ["pages", "history", "attachments"]) {
    await mkdir(path.join(root, sub), { recursive: true })
  }
  process.stderr.write(`[archive] target: ${root}\n`)

  const docHost = new URL(requireEnv("DOCMOST_BASE_URL")).host
  const spaces = (await client.listSpaces()).items
  const pageRecords: PageRecord[] = []
  const attachments = new Map<string, AttachmentRecord>()
  const writtenFiles: string[] = []

  for (const space of spaces) {
    process.stderr.write(`\n[archive] space "${space.name}"...\n`)
    const tree = await walkSpaceTree(client, space.id)
    for (const node of tree) {
      const md = await client.getPageContent({ pageId: node.id })
      const full = await client.getPageJson({ pageId: node.id })
      const markdown = typeof md.content === "string" ? md.content : ""

      const mdPath = path.join(root, "pages", `${node.id}.md`)
      const jsonPath = path.join(root, "pages", `${node.id}.json`)
      await writeProtected(mdPath, markdown)
      await writeProtected(
        jsonPath,
        JSON.stringify(
          {
            id: full.id,
            slugId: full.slugId,
            title: full.title,
            parentPageId: full.parentPageId,
            position: node.position,
            depth: node.depth,
            creatorId: full.creatorId,
            lastUpdatedById: full.lastUpdatedById,
            createdAt: full.createdAt,
            updatedAt: full.updatedAt,
            permissions: full.permissions,
            prosemirror: full.content,
          },
          null,
          2,
        ),
      )
      writtenFiles.push(mdPath, jsonPath)

      // asset references (dedupe, track multi-page references)
      const assetRefs = [...new Set(markdown.match(FILE_LINK_RE) ?? [])]
      for (const url of assetRefs) {
        const rec = ensureAttachment(attachments, url, root)
        rec.referencedByPages.push(node.id)
      }

      // links
      const links = countLinks(markdown, docHost)

      // version history (list + per-entry content)
      const { available, exported, gaps } = await archiveHistory(client, node.id, root, writtenFiles)

      pageRecords.push({
        id: node.id,
        slugId: node.slugId,
        title: node.title,
        parentPageId: node.parentPageId,
        position: node.position,
        depth: node.depth,
        creatorId: full.creatorId,
        lastUpdatedById: full.lastUpdatedById,
        createdAt: full.createdAt,
        updatedAt: full.updatedAt,
        permissions: full.permissions,
        markdownBytes: Buffer.byteLength(markdown, "utf8"),
        historyAvailable: available,
        historyExported: exported,
        historyGaps: gaps,
        externalLinks: links.external,
        internalLinks: links.internal,
        assetRefs,
      })
      process.stderr.write(".")
    }
  }

  // Download attachment bytes (resumable), compute real size + SHA-256.
  process.stderr.write(`\n[archive] ${attachments.size} distinct attachments...\n`)
  let attGaps = 0
  for (const rec of attachments.values()) {
    if (execute) {
      if (await fileExists(rec.localPath)) {
        const buf = await readFile(rec.localPath)
        rec.size = buf.length
        rec.sha256 = sha256(buf)
      } else {
        const buf = await client.downloadFile(rec.url)
        if (!buf) {
          attGaps++
          process.stderr.write("x")
          continue
        }
        await writeProtectedBuffer(rec.localPath, buf)
        writtenFiles.push(rec.localPath)
        rec.size = buf.length
        rec.sha256 = sha256(buf)
      }
    } else {
      rec.size = await client.headFileSize(rec.url)
    }
    process.stderr.write(".")
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    source: {
      host: docHost,
      spaceCount: spaces.length,
      spaces: spaces.map((s) => ({ id: s.id, name: s.name, slug: s.slug, visibility: s.visibility })),
    },
    mode: execute ? "full (bytes downloaded)" : "dry-run (metadata + sizes only)",
    totals: {
      pages: pageRecords.length,
      maxDepth: Math.max(0, ...pageRecords.map((p) => p.depth)),
      attachmentsDistinct: attachments.size,
      attachmentsMultiReferenced: [...attachments.values()].filter((a) => a.referencedByPages.length > 1)
        .length,
      historyAvailableTotal: pageRecords.reduce((s, p) => s + p.historyAvailable, 0),
      historyExportedTotal: pageRecords.reduce((s, p) => s + p.historyExported, 0),
      historyGapsTotal: pageRecords.reduce((s, p) => s + p.historyGaps.length, 0),
      attachmentDownloadGaps: attGaps,
      externalLinks: pageRecords.reduce((s, p) => s + p.externalLinks, 0),
      internalLinks: pageRecords.reduce((s, p) => s + p.internalLinks, 0),
    },
    gapsNote:
      "historyAvailable = entries listed by /api/pages/history; historyExported = entries whose content was retrieved via /api/pages/history/info. Any shortfall is listed per page under historyGaps.",
    pages: pageRecords,
    attachments: [...attachments.values()],
  }
  const manifestPath = path.join(root, "manifest.json")
  await writeProtected(manifestPath, JSON.stringify(manifest, null, 2))

  // checksums of every exported file
  const lines: string[] = []
  for (const f of [...new Set(writtenFiles)].sort()) {
    lines.push(`${sha256(await readFile(f))}  ${path.relative(root, f)}`)
  }
  await writeProtected(path.join(root, "checksums.sha256"), `${lines.join("\n")}\n`)

  process.stderr.write(
    `\n[archive] done: ${manifest.totals.pages} pages, ${manifest.totals.attachmentsDistinct} attachments, ` +
      `history ${manifest.totals.historyExportedTotal}/${manifest.totals.historyAvailableTotal}, ` +
      `gaps(history:${manifest.totals.historyGapsTotal}, attachments:${attGaps}).\n[archive] manifest: ${manifestPath}\n`,
  )
}

async function archiveHistory(
  client: DocmostClient,
  pageId: string,
  root: string,
  writtenFiles: string[],
): Promise<{ available: number; exported: number; gaps: string[] }> {
  const ids: string[] = []
  let cursor: string | undefined
  for (;;) {
    const res = await client.listPageHistory({ pageId, cursor })
    ids.push(...res.items.map((i) => i.id))
    if (!res.meta?.hasNextPage || !res.meta.nextCursor) break
    cursor = res.meta.nextCursor
  }
  if (ids.length === 0) return { available: 0, exported: 0, gaps: [] }

  const dir = path.join(root, "history", pageId)
  await mkdir(dir, { recursive: true })
  await chmod(dir, 0o700)
  let exported = 0
  const gaps: string[] = []
  for (const historyId of ids) {
    const out = path.join(dir, `${historyId}.json`)
    if (await fileExists(out)) {
      exported++
      continue
    }
    try {
      const info = await client.getPageHistoryInfo({ historyId })
      if (!info || !("content" in info)) {
        gaps.push(historyId)
        continue
      }
      await writeProtected(out, JSON.stringify(info, null, 2))
      writtenFiles.push(out)
      exported++
    } catch {
      gaps.push(historyId)
    }
  }
  return { available: ids.length, exported, gaps }
}

function ensureAttachment(map: Map<string, AttachmentRecord>, url: string, root: string): AttachmentRecord {
  const existing = map.get(url)
  if (existing) return existing
  const parts = url.split("/")
  const fileId = parts[3] ?? "unknown"
  const fileName = decodeURIComponent(parts.slice(4).join("/")) || `${fileId}.bin`
  const safeName = `${fileId}__${fileName.replace(/[^\w.-]+/g, "_")}`
  const rec: AttachmentRecord = {
    url,
    fileId,
    fileName,
    localPath: path.join(root, "attachments", safeName),
    size: null,
    sha256: null,
    referencedByPages: [],
  }
  map.set(url, rec)
  return rec
}

function countLinks(markdown: string, docHost: string): { internal: number; external: number } {
  let internal = 0
  let external = 0
  for (const m of markdown.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const t = m[1]
    if (t.startsWith("/api/files/") || t.startsWith("#")) continue
    let isInternal = false
    if (/^https?:\/\//i.test(t)) {
      try {
        isInternal = new URL(t).host === docHost
      } catch {
        isInternal = false
      }
    } else if (t.startsWith("/")) {
      isInternal = /\/p\/|\/s\//.test(t)
    }
    if (isInternal) internal++
    else external++
  }
  return { internal, external }
}

function resolveArchiveRoot(): string {
  const base = process.env.ARCHIVE_DIR || path.join(os.homedir(), "notion-sync-archive")
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  return path.join(base, "docmost", stamp)
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex")
}

async function writeProtected(p: string, content: string): Promise<void> {
  await writeFile(p, content, "utf8")
  await chmod(p, 0o600)
}

async function writeProtectedBuffer(p: string, content: Buffer): Promise<void> {
  await writeFile(p, content)
  await chmod(p, 0o600)
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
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
