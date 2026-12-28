import "dotenv/config"
import { readFile, readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { DocmostClient } from "./docmost-client.js"

interface SyncEntry {
  docmostPageId: string
  title: string
  contentSynced?: boolean
}

// Key format: "<rootId>::<relPath>" - relPath is relative to that root's own
// content dir (see PageNode.key), so multiple Notion roots share one sync-map
// without colliding, and none of them get a wrapper page for the root id or
// the "content" folder itself.
type SyncMap = Record<string, SyncEntry>

interface PageNode {
  key: string // relPath for real .md files, "<dir>/__index__" for synthetic folder pages
  kind: "page" | "folder"
  title: string
  absPath?: string // only for kind "page"
  parentKey: string | null
}

const NOTION_ID_SUFFIX = /[ _-][0-9a-f]{32}$/i

// Docmost's page-update endpoint has a hard ~1MB JSON body limit that isn't
// configurable via env var (Fastify default, no bodyLimit override in the
// server's FastifyAdapter setup). Stay well under it to leave headroom for
// JSON-escaping overhead (newlines etc. roughly double in size when escaped).
const MAX_CHUNK_BYTES = 500_000

async function main() {
  const baseExportDir = path.resolve(requireEnv("EXPORT_DIR"))
  const spaceId = requireEnv("DOCMOST_SPACE_ID")
  const baseUrl = requireEnv("DOCMOST_BASE_URL")
  const email = requireEnv("DOCMOST_EMAIL")
  const password = requireEnv("DOCMOST_PASSWORD")
  const syncMapPath = path.resolve("./sync-map.json")

  const client = new DocmostClient(baseUrl)
  await client.login(email, password)

  const syncMap: SyncMap = await loadSyncMap(syncMapPath)
  const roots = await findRootContentDirs(baseExportDir)
  if (roots.length === 0) {
    throw new Error(`No "<rootId>/content" folders found under ${baseExportDir}`)
  }

  let totalNodes = 0
  const failures: Array<{ key: string; title: string; error: string }> = []

  for (const { rootId, contentDir } of roots) {
    console.log(`\n--- Root ${rootId} ---`)
    const result = await syncRoot({ client, spaceId, rootId, exportDir: contentDir, syncMap })
    totalNodes += result.nodeCount
    failures.push(...result.failures)
    await saveSyncMap(syncMapPath, syncMap)
  }

  console.log(
    `\nDone. ${totalNodes} pages processed across ${roots.length} roots, ${failures.length} failed.`,
  )
  if (failures.length > 0) {
    console.log("Failures:")
    for (const f of failures) console.log(`  - ${f.title} (${f.key}): ${f.error}`)
  }
}

async function findRootContentDirs(
  baseExportDir: string,
): Promise<Array<{ rootId: string; contentDir: string }>> {
  const roots: Array<{ rootId: string; contentDir: string }> = []
  for (const entry of await readdir(baseExportDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const contentDir = path.join(baseExportDir, entry.name, "content")
    if (await fileExists(contentDir)) {
      roots.push({ rootId: entry.name, contentDir })
    }
  }
  return roots
}

async function syncRoot(params: {
  client: DocmostClient
  spaceId: string
  rootId: string
  exportDir: string
  syncMap: SyncMap
}): Promise<{ nodeCount: number; failures: Array<{ key: string; title: string; error: string }> }> {
  const { client, spaceId, rootId, exportDir, syncMap } = params
  const failures: Array<{ key: string; title: string; error: string }> = []

  const mdFiles = await findMarkdownFiles(exportDir)
  const nodes = buildPageTree(exportDir, mdFiles)
  const byKey = new Map(nodes.map((n) => [n.key, n]))
  const mapKey = (nodeKey: string) => `${rootId}::${nodeKey}`

  // Pass 1: create pages in parent-before-child order so parentPageId is always known.
  const created = new Set<string>()

  async function ensurePageCreated(node: PageNode): Promise<void> {
    if (created.has(node.key)) return
    if (node.parentKey) {
      const parent = byKey.get(node.parentKey)
      if (parent) await ensurePageCreated(parent)
    }

    const existing = syncMap[mapKey(node.key)]
    if (existing) {
      created.add(node.key)
      return
    }

    const parentPageId = node.parentKey ? syncMap[mapKey(node.parentKey)]?.docmostPageId : undefined

    const page = await client.createPage({ spaceId, parentPageId, title: node.title })
    syncMap[mapKey(node.key)] = { docmostPageId: page.id, title: node.title }
    created.add(node.key)
    console.log(`Created ${node.kind} "${node.title}" (${node.key}) -> ${page.id}`)
  }

  for (const node of nodes) {
    try {
      await ensurePageCreated(node)
    } catch (err) {
      failures.push({ key: node.key, title: node.title, error: String(err) })
      console.error(`Failed to create "${node.title}" (${node.key}): ${err}`)
    }
  }

  // Pass 2: upload assets + rewrite links, then push content (real pages only).
  for (const node of nodes) {
    if (node.kind !== "page" || !node.absPath) continue
    const entry = syncMap[mapKey(node.key)]
    if (!entry) continue // creation failed above, already recorded
    if (entry.contentSynced) continue // avoid re-uploading assets on retries

    try {
      let content = await readFile(node.absPath, "utf8")
      content = renderFrontmatterProperties(content)

      content = await uploadAndRewriteAssets(client, entry.docmostPageId, node.absPath, exportDir, content)
      content = rewriteInternalLinks(content, node.absPath, exportDir, syncMap, mapKey)

      const chunks = splitIntoChunks(content, MAX_CHUNK_BYTES)
      await client.updatePageContent({ pageId: entry.docmostPageId, markdown: chunks[0] })

      for (let i = 1; i < chunks.length; i++) {
        const partKey = `${node.key}#part${i + 1}`
        let partEntry = syncMap[mapKey(partKey)]
        if (!partEntry) {
          const partTitle = `${entry.title} (Teil ${i + 1})`
          const partPage = await client.createPage({
            spaceId,
            parentPageId: entry.docmostPageId,
            title: partTitle,
          })
          partEntry = { docmostPageId: partPage.id, title: partTitle }
          syncMap[mapKey(partKey)] = partEntry
        }
        await client.updatePageContent({ pageId: partEntry.docmostPageId, markdown: chunks[i] })
        partEntry.contentSynced = true
      }

      if (chunks.length > 1) {
        console.log(
          `Updated content for "${entry.title}" (${node.key}) - split into ${chunks.length} pages (too large for a single request)`,
        )
      } else {
        console.log(`Updated content for "${entry.title}" (${node.key})`)
      }
      entry.contentSynced = true
    } catch (err) {
      failures.push({ key: node.key, title: entry.title, error: String(err) })
      console.error(`Failed to update content for "${entry.title}" (${node.key}): ${err}`)
    }
  }

  return { nodeCount: nodes.length, failures }
}

async function findMarkdownFiles(exportDir: string): Promise<string[]> {
  const results: string[] = []
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === ".downloader" || entry.name === "node_modules") continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        results.push(full)
      }
    }
  }
  await walk(exportDir)
  return results
}

// Builds the page tree, inserting a synthetic "folder" page for any directory
// that groups markdown files but has no representative .md of its own - this
// happens for Notion databases, which notion-downloader exports as a folder
// of row-pages with no index page.
function buildPageTree(exportDir: string, mdFiles: string[]): PageNode[] {
  const relPaths = new Set(mdFiles.map((f) => toPosix(path.relative(exportDir, f))))
  const dirKeyCache = new Map<string, string | null>()
  const folderNodes: PageNode[] = []

  function representativeMdFor(dir: string): string | null {
    const dirName = path.posix.basename(dir)
    const dirParent = path.posix.dirname(dir)
    const candidates = [
      path.posix.join(dirParent === "." ? "" : dirParent, `${dirName}.md`),
      path.posix.join(dir, "index.md"),
      path.posix.join(dir, "README.md"),
    ]
    return candidates.find((c) => relPaths.has(c)) ?? null
  }

  // Returns the node key that children directly inside `dir` should use as
  // their parent, or null if `dir` is the export root (top-level, no parent).
  function resolveDirKey(dir: string): string | null {
    if (dir === ".") return null
    const cached = dirKeyCache.get(dir)
    if (cached !== undefined) return cached

    const representative = representativeMdFor(dir)
    if (representative) {
      dirKeyCache.set(dir, representative)
      return representative
    }

    const key = `${dir}/__index__`
    dirKeyCache.set(dir, key) // set before recursing to guard against cycles
    const title = deriveTitle(path.posix.basename(dir))
    folderNodes.push({
      key,
      kind: "folder",
      title,
      parentKey: resolveDirKey(path.posix.dirname(dir)),
    })
    return key
  }

  const pageNodes: PageNode[] = mdFiles.map((absPath) => {
    const relPath = toPosix(path.relative(exportDir, absPath))
    const dir = path.posix.dirname(relPath)
    return {
      key: relPath,
      kind: "page",
      title: deriveTitle(path.basename(absPath, ".md")),
      absPath,
      parentKey: resolveDirKey(dir),
    }
  })

  return [...folderNodes, ...pageNodes]
}

const FRONTMATTER_SKIP_KEYS = new Set(["title", "name", "id", "cover", "created_time", "last_edited_time"])

// Docmost's markdown import strips YAML frontmatter entirely, which would
// silently drop Notion database properties (price, tags, etc.) - render them
// as a small property list at the top of the body instead.
function renderFrontmatterProperties(content: string): string {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/)
  if (!match) return content

  const [, frontmatter, body] = match
  const lines: string[] = []
  for (const line of frontmatter.split(/\r?\n/)) {
    const kv = line.match(/^([^:]+):\s*(.*)$/)
    if (!kv) continue
    const [, rawKey, value] = kv
    const key = rawKey.trim()
    if (FRONTMATTER_SKIP_KEYS.has(key.toLowerCase())) continue
    if (!value.trim()) continue
    lines.push(`- **${key}:** ${value.trim()}`)
  }

  if (lines.length === 0) return body.trim()
  return `${lines.join("\n")}\n\n${body.trim()}`
}

// Splits oversized content into chunks under maxBytes, preferring to break at
// top-level ("# ") heading boundaries so each chunk stays self-contained.
// Falls back to line-level splitting for a single section that alone exceeds
// maxBytes (rare, but guarantees no chunk ever violates the limit).
function splitIntoChunks(content: string, maxBytes: number): string[] {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) return [content]

  const sections: string[] = []
  let current = ""
  for (const line of content.split("\n")) {
    if (/^# /.test(line) && current) {
      sections.push(current)
      current = line
    } else {
      current = current ? `${current}\n${line}` : line
    }
  }
  if (current) sections.push(current)

  const chunks: string[] = []
  let buffer = ""
  for (const section of sections) {
    const candidate = buffer ? `${buffer}\n\n${section}` : section
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      buffer = candidate
      continue
    }
    if (buffer) chunks.push(buffer)
    if (Buffer.byteLength(section, "utf8") <= maxBytes) {
      buffer = section
    } else {
      // a single section is itself too large - split by lines as a fallback
      chunks.push(...splitLinesByByteSize(section, maxBytes))
      buffer = ""
    }
  }
  if (buffer) chunks.push(buffer)
  return chunks
}

function splitLinesByByteSize(text: string, maxBytes: number): string[] {
  const chunks: string[] = []
  let buffer = ""
  for (const line of text.split("\n")) {
    const candidate = buffer ? `${buffer}\n${line}` : line
    if (Buffer.byteLength(candidate, "utf8") > maxBytes && buffer) {
      chunks.push(buffer)
      buffer = line
    } else {
      buffer = candidate
    }
  }
  if (buffer) chunks.push(buffer)
  return chunks
}

function deriveTitle(rawName: string): string {
  // notion-downloader names files/folders after the real Notion title, which is
  // more reliable than the first markdown heading - Notion pages often open
  // with an unrelated section heading (e.g. "Zutaten", "Ablauf") rather than
  // repeating the page title in the body.
  return rawName.replace(NOTION_ID_SUFFIX, "").trim() || rawName
}

// notion-downloader emits both absolute paths (rooted at the export/content
// dir, e.g. "/Anleitungen/Recipe box/Tofu Burger/img.png") and, potentially,
// relative ones - resolve accordingly instead of always resolving relative
// to the referencing file (which turns a leading "/" into the OS root).
function resolveContentPath(nodeAbsPath: string, exportDir: string, rawTarget: string): string {
  const target = decodeURIComponent(rawTarget)
  if (target.startsWith("/")) {
    return path.join(exportDir, target)
  }
  return path.resolve(path.dirname(nodeAbsPath), target)
}

async function uploadAndRewriteAssets(
  client: DocmostClient,
  pageId: string,
  nodeAbsPath: string,
  exportDir: string,
  content: string,
): Promise<string> {
  const linkPattern = /!?\[([^\]]*)\]\(([^)]+)\)/g
  const replacements: Array<{ original: string; replacement: string }> = []

  for (const match of content.matchAll(linkPattern)) {
    const [full, label, target] = match
    if (/^https?:\/\//i.test(target) || target.startsWith("#")) continue
    if (target.toLowerCase().endsWith(".md")) continue // handled by rewriteInternalLinks

    const assetAbsPath = resolveContentPath(nodeAbsPath, exportDir, target)
    if (!(await fileExists(assetAbsPath))) continue

    const uploaded = await client.uploadFile({ pageId, filePath: assetAbsPath })
    const isImage = full.startsWith("!")
    const newTarget = `/api/files/${uploaded.id}/${encodeURIComponent(uploaded.fileName)}`
    replacements.push({ original: full, replacement: `${isImage ? "!" : ""}[${label}](${newTarget})` })
  }

  let result = content
  for (const { original, replacement } of replacements) {
    result = result.replaceAll(original, replacement)
  }
  return result
}

function rewriteInternalLinks(
  content: string,
  nodeAbsPath: string,
  exportDir: string,
  syncMap: SyncMap,
  mapKey: (nodeKey: string) => string,
): string {
  const linkPattern = /\[([^\]]*)\]\(([^)]+)\)/g
  return content.replace(linkPattern, (full, label, target) => {
    if (!target.toLowerCase().endsWith(".md")) return full

    const [targetPath, fragment] = target.split("#")
    const absTarget = resolveContentPath(nodeAbsPath, exportDir, targetPath)
    const relTarget = toPosix(path.relative(exportDir, absTarget))

    const targetEntry = syncMap[mapKey(relTarget)]
    if (!targetEntry) return full // leave as-is; run again after target page exists

    // NOTE: Docmost's actual page URL scheme (slug/space prefix) wasn't verified against
    // a live instance. Confirm this against your Docmost instance during the test run and adjust.
    const baseUrl = requireEnv("DOCMOST_BASE_URL").replace(/\/$/, "")
    const url = `${baseUrl}/p/${targetEntry.docmostPageId}${fragment ? `#${fragment}` : ""}`
    return `[${label}](${url})`
  })
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function loadSyncMap(p: string): Promise<SyncMap> {
  try {
    return JSON.parse(await readFile(p, "utf8"))
  } catch {
    return {}
  }
}

async function saveSyncMap(p: string, map: SyncMap): Promise<void> {
  await writeFile(p, JSON.stringify(map, null, 2), "utf8")
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/")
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
