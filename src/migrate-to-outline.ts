import "dotenv/config"
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { DocmostClient } from "./docmost-client.js"
import { walkSpaceTree } from "./docmost-tree.js"
import { OutlineClient } from "./outline-client.js"
import { SYNTHETIC_PAGES } from "./synthetic-fixtures.js"
import {
  assetUrls,
  clampTitle,
  computeSiblingOrder,
  contentTypeFor,
  convertDetailsSummary,
  countAssets,
  fileNameFromUrl,
  hasDrifted,
  oneLine,
  rewriteInternalLinks,
} from "./transform.js"

// Phase 2, step 3: Docmost -> Outline migrator.
// - Dry-run is the DEFAULT; writes happen only with --execute.
// - Writes go into the target collection (default "Migration-Test"); in this
//   phase that must be the private test collection, never a production one.
// - Idempotent via a persistent id map; parent-before-child; sibling order
//   preserved; attachments uploaded; internal links rewritten; resumable.
//
// Flags:
//   --execute                 perform writes (otherwise plan only)
//   --collection <name>       target Outline collection (default Migration-Test)
//   --space <id>              Docmost space id (default: the only/first space)
//   --only <id,id,...>        migrate exactly these Docmost pages (flat, re-rooted)
//   --synthetic               also migrate built-in synthetic fixture pages
//   --map <path>              id-map file (default ./migration-map.json)

interface MapEntry {
  outlineId: string
  title: string
  url?: string
  parentKey: string | null
  order: number // position among its siblings in the source
  contentSynced?: boolean
  attachmentsComplete?: boolean // true when the page has 0 remaining attachment gaps
  sourceUpdatedAt?: string // Docmost updatedAt at last sync (drift detection)
}
interface AttachmentEntry {
  outlineId: string
  outlineUrl: string
  sha256: string
  bytes: number
}
interface MigrationMap {
  profile: "test" | "production"
  collections: Record<string, string> // name -> outline collection id
  pages: Record<string, MapEntry> // "docmost:<id>" | "syn:<key>" -> entry
  attachments: Record<string, AttachmentEntry> // docmost file url -> uploaded Outline attachment
}

// A unit of migration, source-agnostic (Docmost page or synthetic fixture).
interface SourcePage {
  key: string // map key, e.g. "docmost:<id>" or "syn:<key>"
  title: string
  parentKey: string | null
  docmostPageId?: string // set for Docmost-sourced pages
  inlineMarkdown?: string // set for synthetic pages
  slugId?: string // Docmost slugId, for internal-link resolution
}

interface Args {
  execute: boolean
  production: boolean
  collection: string
  space?: string
  only: string[]
  synthetic: boolean
  mapPath: string
  maxUploadBytes?: number
  force: boolean
}

const TEST_COLLECTIONS = new Set(["Migration-Test", "Migration-Test-clean", "Migration-Test-2b"])

async function main() {
  const args = parseArgs()
  const profile: MigrationMap["profile"] = args.production ? "production" : "test"
  const mode = args.execute ? "EXECUTE" : "DRY-RUN"
  log(
    `[migrate] mode=${mode} profile=${profile} collection="${args.collection}" map=${path.basename(args.mapPath)}`,
  )

  // Guard rails: test and production must not cross-contaminate ids.
  if (profile === "production" && TEST_COLLECTIONS.has(args.collection)) {
    throw new Error(`Refusing to run a production migration into test collection "${args.collection}"`)
  }
  if (profile === "test" && !TEST_COLLECTIONS.has(args.collection)) {
    throw new Error(
      `Test profile must target a test collection (${[...TEST_COLLECTIONS].join(", ")}); got "${args.collection}". Use --production for real collections.`,
    )
  }

  const docmost = new DocmostClient(requireEnv("DOCMOST_BASE_URL"))
  await docmost.login(requireEnv("DOCMOST_EMAIL"), requireEnv("DOCMOST_PASSWORD"))
  const outline = new OutlineClient(requireEnv("OUTLINE_BASE_URL"), requireEnv("OUTLINE_API_KEY"))
  const docHost = new URL(requireEnv("DOCMOST_BASE_URL")).host

  const map = await loadMap(args.mapPath)
  if (map.profile && map.profile !== profile) {
    throw new Error(
      `Map "${args.mapPath}" belongs to profile "${map.profile}" but this run is "${profile}". Use a separate --map file.`,
    )
  }
  map.profile = profile
  const sources = await buildSources(docmost, args)
  log(`[migrate] ${sources.length} source pages selected`)

  const report = {
    mode,
    profile,
    collection: args.collection,
    planned: { collections: 0, documents: 0 },
    created: { collections: 0, documents: 0, attachments: 0 },
    skipped: { documents: 0 },
    resynced: { drift: 0, attachmentBackfill: 0 },
    attachments: { uploaded: 0, reused: 0, bytes: 0, failed: 0 },
    assetGaps: [] as Array<{ page: string; fileName: string; sizeBytes: number; reason: string }>,
    links: { internalRewritten: 0, internalUnresolved: 0 },
    failures: [] as Array<{ key: string; title: string; error: string }>,
  }

  // --- collection ---
  let collectionId = map.collections[args.collection]
  if (!collectionId) {
    const existing = (await outline.listCollections()).data.find((c) => c.name === args.collection)
    if (existing) {
      collectionId = existing.id
      if (args.execute) {
        map.collections[args.collection] = existing.id
        await saveMap(args.mapPath, map)
      }
    }
  }
  if (!collectionId) {
    report.planned.collections = 1
    if (args.execute) {
      const col = await outline.createCollection({
        name: args.collection,
        description: "Docmost -> Outline migration (Phase 2 test)",
      })
      collectionId = col.id
      map.collections[args.collection] = collectionId
      await saveMap(args.mapPath, map)
      report.created.collections = 1
      log(`[migrate] created private collection "${args.collection}" -> ${collectionId}`)
    } else {
      log(`[migrate] would create private collection "${args.collection}"`)
    }
  } else {
    log(`[migrate] reuse collection "${args.collection}" -> ${collectionId}`)
  }

  if (args.execute && !collectionId) throw new Error("No target collection id available")

  // --- pass 1: create documents, parent-before-child ---
  const bySrcKey = new Map(sources.map((s) => [s.key, s]))
  const created = new Set<string>()

  // sibling order per parent (sources are already parent-before-child, siblings
  // in source order) - persisted so validation can verify ordering.
  const orderByKey = computeSiblingOrder(sources)

  async function ensureDoc(src: SourcePage): Promise<void> {
    if (created.has(src.key)) return
    if (src.parentKey) {
      const parent = bySrcKey.get(src.parentKey)
      if (parent) await ensureDoc(parent)
    }
    const prior = map.pages[src.key]
    if (prior) {
      // Backfill structural metadata for entries created before it was tracked.
      if (prior.parentKey === undefined || prior.order === undefined) {
        prior.parentKey = src.parentKey
        prior.order = orderByKey.get(src.key) ?? 0
        if (args.execute) await saveMap(args.mapPath, map)
      }
      created.add(src.key)
      report.skipped.documents++
      return
    }
    report.planned.documents++
    if (!args.execute) {
      created.add(src.key)
      log(`[migrate] would create document "${src.title}" (${src.key})`)
      return
    }
    const parentDocumentId = src.parentKey ? map.pages[src.parentKey]?.outlineId : undefined
    // Create with placeholder text first; real content pushed in pass 2 (after
    // all docs exist, so internal links can resolve). publish=true so it's live.
    const doc = await outline.createDocument({
      title: src.title,
      text: "",
      collectionId: collectionId as string,
      parentDocumentId,
      publish: true,
    })
    map.pages[src.key] = {
      outlineId: doc.id,
      title: src.title,
      url: doc.url,
      parentKey: src.parentKey,
      order: orderByKey.get(src.key) ?? 0,
    }
    await saveMap(args.mapPath, map) // persist immediately: no dup on resume
    created.add(src.key)
    report.created.documents++
    log(`[migrate] created "${src.title}" -> ${doc.id}`)
  }

  // Outline inserts each newly created document at the TOP of its sibling group
  // (verified on this instance; documents.move is out of scope for this key), so
  // creating siblings in REVERSE source order yields the correct source order in
  // the sidebar. Parents are still created before children (creationOrder is a
  // parent-before-child traversal).
  const creationOrder = buildCreationOrder(sources)
  for (const src of creationOrder) {
    try {
      await ensureDoc(src)
    } catch (err) {
      report.failures.push({ key: src.key, title: src.title, error: String(err) })
      logErr(`create failed "${src.title}" (${src.key}): ${err}`)
    }
  }

  // --- pass 2: content (attachments + link rewrite), skip already-synced ---
  // Resolve target urls for internal link rewriting across all known docs. In
  // dry-run there are no real urls yet, so use a stable placeholder per key so
  // link resolution can still be planned/counted.
  const urlForKey = (key: string): string | undefined =>
    args.execute ? map.pages[key]?.url : created.has(key) ? `dry://${key}` : undefined
  const slugToUrl = new Map<string, string>()
  const synKeyToUrl = new Map<string, string>()
  for (const src of sources) {
    const url = urlForKey(src.key)
    if (!url) continue
    if (src.slugId) slugToUrl.set(src.slugId, url)
    if (src.key.startsWith("syn:")) synKeyToUrl.set(src.key.slice(4), url)
  }

  for (const src of sources) {
    const entry = map.pages[src.key]
    if (!args.execute) {
      if (!created.has(src.key)) continue // creation was not planned (already exists)
    } else {
      if (!entry) continue // creation failed
      // Decide whether this page needs a (re)sync: not yet synced, has pending
      // attachment gaps (e.g. after the Outline limit was raised), or the source
      // changed in Docmost since the last sync (drift).
      const current = src.docmostPageId ? await docmost.getPageJson({ pageId: src.docmostPageId }) : undefined
      const currentUpdatedAt = current?.updatedAt
      const drift = hasDrifted(entry.sourceUpdatedAt, currentUpdatedAt)
      // Only a confirmed attachmentsComplete===true counts as done; undefined
      // (entries predating the field) is treated as pending and re-checked once.
      const attachmentsPending = entry.attachmentsComplete !== true
      if (!args.force && entry.contentSynced && !attachmentsPending && !drift) {
        report.skipped.documents++
        continue
      }
      if (entry.contentSynced && drift) report.resynced.drift++
      if (entry.contentSynced && attachmentsPending) report.resynced.attachmentBackfill++
      entry.sourceUpdatedAt = currentUpdatedAt ?? entry.sourceUpdatedAt
    }
    try {
      let markdown = src.inlineMarkdown
      if (markdown === undefined) {
        if (!src.docmostPageId) throw new Error("source page has neither inline markdown nor a Docmost id")
        markdown = await fetchDocmostMarkdown(docmost, src.docmostPageId)
      }
      // Normalize Docmost collapsible <details>/<summary> blocks to headings
      // (Outline would otherwise render the raw tags as text).
      markdown = convertDetailsSummary(markdown)

      if (args.execute && entry) {
        // Regenerate from fresh source each time: a successful retry produces
        // marker-free text, so a previously-written gap notice disappears.
        const r = await uploadAndRewriteAssets(
          docmost,
          outline,
          entry.outlineId,
          markdown,
          map.attachments,
          args.maxUploadBytes,
        )
        markdown = r.markdown
        report.attachments.uploaded += r.uploaded
        report.attachments.reused += r.reused
        report.attachments.bytes += r.bytes
        report.attachments.failed += r.failed
        for (const g of r.gaps) report.assetGaps.push({ page: src.title, ...g })

        const lr = rewriteInternalLinks(markdown, docHost, slugToUrl, synKeyToUrl)
        markdown = lr.markdown
        report.links.internalRewritten += lr.rewritten
        report.links.internalUnresolved += lr.unresolved

        await outline.updateDocument({ id: entry.outlineId, text: markdown, title: src.title })
        entry.contentSynced = true
        entry.attachmentsComplete = r.gaps.length === 0
        await saveMap(args.mapPath, map)
        log(
          `[migrate] content synced "${src.title}"${r.gaps.length ? ` (${r.gaps.length} attachment gap(s))` : ""}`,
        )
      } else {
        report.attachments.uploaded += countAssets(markdown) // planned
        const lr = rewriteInternalLinks(markdown, docHost, slugToUrl, synKeyToUrl)
        report.links.internalRewritten += lr.rewritten
        report.links.internalUnresolved += lr.unresolved
        log(`[migrate] would sync content "${src.title}" (${Buffer.byteLength(markdown)} bytes)`)
      }
    } catch (err) {
      report.failures.push({ key: src.key, title: src.title, error: String(err) })
      logErr(`content failed "${src.title}" (${src.key}): ${err}`)
    }
  }

  await writeFile(path.resolve("./migration-report.json"), JSON.stringify(report, null, 2))
  log(
    `\n[migrate] ${mode} done. collections +${report.created.collections}/${report.planned.collections}, ` +
      `documents +${report.created.documents}/${report.planned.documents} (skipped ${report.skipped.documents}, ` +
      `resynced drift ${report.resynced.drift}/attachments ${report.resynced.attachmentBackfill}), ` +
      `attachments ${report.attachments.uploaded} up / ${report.attachments.reused} reused (${(report.attachments.bytes / 1e6).toFixed(1)}MB, failed ${report.attachments.failed}), ` +
      `links rewritten ${report.links.internalRewritten} unresolved ${report.links.internalUnresolved}, ` +
      `assetGaps ${report.assetGaps.length}, failures ${report.failures.length}.`,
  )
  if (report.assetGaps.length) {
    log(`[migrate] NOT-migrated attachments (decision required):`)
    for (const g of report.assetGaps)
      log(`  - [${g.page}] ${g.fileName} (${(g.sizeBytes / 1e6).toFixed(2)}MB): ${g.reason}`)
  }
  if (report.failures.length) {
    for (const f of report.failures) logErr(`  - ${f.title} (${f.key}): ${f.error}`)
  }
}

async function buildSources(docmost: DocmostClient, args: Args): Promise<SourcePage[]> {
  const sources: SourcePage[] = []

  const spaceId = args.space ?? (await docmost.listSpaces()).items[0]?.id
  if (!spaceId) throw new Error("No Docmost space found")

  if (args.only.length > 0) {
    // Exactly the listed pages, flat (each becomes a top-level doc). Minimal,
    // controlled selection for the test migration.
    for (const id of args.only) {
      const full = await docmost.getPageJson({ pageId: id })
      sources.push({
        key: `docmost:${id}`,
        title: clampTitle(full.title || "Untitled"),
        parentKey: null,
        docmostPageId: id,
        slugId: full.slugId,
      })
    }
  } else if (!args.synthetic) {
    // Full space: preserve complete hierarchy + order.
    const tree = await walkSpaceTree(docmost, spaceId)
    for (const node of tree) {
      sources.push({
        key: `docmost:${node.id}`,
        title: clampTitle(node.title || "Untitled"),
        parentKey: node.parentPageId ? `docmost:${node.parentPageId}` : null,
        docmostPageId: node.id,
        slugId: node.slugId,
      })
    }
  }

  if (args.synthetic) {
    for (const p of SYNTHETIC_PAGES) {
      sources.push({
        key: `syn:${p.key}`,
        title: p.title,
        parentKey: p.parentKey ? `syn:${p.parentKey}` : null,
        inlineMarkdown: p.markdown,
      })
    }
  }
  return sources
}

// Parent-before-child traversal with siblings in REVERSE source order (see call
// site: counteracts Outline's prepend-at-top insertion to preserve order).
function buildCreationOrder(sources: SourcePage[]): SourcePage[] {
  const childrenByParent = new Map<string, SourcePage[]>()
  for (const s of sources) {
    const pk = s.parentKey ?? "__root__"
    const list = childrenByParent.get(pk) ?? []
    list.push(s)
    childrenByParent.set(pk, list)
  }
  const out: SourcePage[] = []
  const emit = (parentKey: string): void => {
    const kids = childrenByParent.get(parentKey) ?? []
    for (let i = kids.length - 1; i >= 0; i--) {
      out.push(kids[i])
      emit(kids[i].key)
    }
  }
  emit("__root__")
  return out
}

async function fetchDocmostMarkdown(docmost: DocmostClient, pageId: string): Promise<string> {
  const info = await docmost.getPageContent({ pageId })
  return typeof info.content === "string" ? info.content : ""
}

interface AssetGap {
  fileName: string
  sizeBytes: number
  reason: string
}

async function uploadAndRewriteAssets(
  docmost: DocmostClient,
  outline: OutlineClient,
  documentId: string,
  markdown: string,
  attachmentMap: Record<string, AttachmentEntry>,
  maxUploadBytes?: number,
): Promise<{
  markdown: string
  uploaded: number
  reused: number
  bytes: number
  failed: number
  gaps: AssetGap[]
}> {
  const urls = assetUrls(markdown)
  let uploaded = 0
  let reused = 0
  let bytes = 0
  let failed = 0
  let result = markdown
  const gaps: AssetGap[] = []

  for (const url of urls) {
    const fileName = fileNameFromUrl(url)
    // Reuse a prior successful upload (same Docmost file) - no duplicate upload
    // on resume/retry/re-sync.
    const prior = attachmentMap[url]
    if (prior) {
      result = result.split(url).join(prior.outlineUrl)
      reused++
      continue
    }
    const buffer = await docmost.downloadFile(url)
    if (!buffer) {
      failed++
      gaps.push({ fileName, sizeBytes: 0, reason: "download from Docmost failed" })
      continue
    }
    // Optional client-side pre-flight guard: skip (and flag) files above a
    // known server limit without a wasted upload round-trip.
    if (maxUploadBytes && buffer.length > maxUploadBytes) {
      failed++
      gaps.push({
        fileName,
        sizeBytes: buffer.length,
        reason: `exceeds configured max-upload-bytes=${maxUploadBytes}`,
      })
      result = result.split(url).join(`about:blank#not-migrated-${encodeURIComponent(fileName)}`)
      continue
    }
    try {
      const att = await outline.uploadAttachment({
        documentId,
        fileName,
        contentType: contentTypeFor(fileName),
        buffer,
      })
      result = result.split(url).join(att.url)
      attachmentMap[url] = {
        outlineId: att.id,
        outlineUrl: att.url,
        sha256: createHash("sha256").update(buffer).digest("hex"),
        bytes: buffer.length,
      }
      uploaded++
      bytes += buffer.length
    } catch (err) {
      // Per-attachment failure (e.g. Outline's upload size limit) must NOT drop
      // the whole page or silently discard the source. Leave a visible marker,
      // keep migrating the page, and record the gap for an explicit decision.
      failed++
      gaps.push({ fileName, sizeBytes: buffer.length, reason: oneLine(String(err)) })
      result = result.split(url).join(`about:blank#not-migrated-${encodeURIComponent(fileName)}`)
    }
  }

  if (gaps.length > 0) {
    const notes = gaps
      .map(
        (g) =>
          `> - ${g.fileName}${g.sizeBytes ? ` (${(g.sizeBytes / 1e6).toFixed(2)} MB)` : ""}: ${g.reason}`,
      )
      .join("\n")
    result = `${result}\n\n> ⚠️ Nicht migrierte Anhänge (Entscheidung erforderlich):\n${notes}\n`
  }
  return { markdown: result, uploaded, reused, bytes, failed, gaps }
}

function parseArgs(): Args {
  const argv = process.argv.slice(2)
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const production = argv.includes("--production")
  // Separate default id-maps per profile so test and production never share ids.
  const defaultMap = production ? "./migration-map.prod.json" : "./migration-map.json"
  return {
    execute: argv.includes("--execute"),
    production,
    collection: get("--collection") ?? "Migration-Test",
    space: get("--space"),
    only: (get("--only") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    synthetic: argv.includes("--synthetic"),
    mapPath: path.resolve(get("--map") ?? defaultMap),
    maxUploadBytes: get("--max-upload-bytes") ? Number(get("--max-upload-bytes")) : undefined,
    force: argv.includes("--force"),
  }
}

async function loadMap(p: string): Promise<MigrationMap> {
  try {
    const parsed = JSON.parse(await readFile(p, "utf8"))
    return {
      profile: parsed.profile,
      collections: parsed.collections ?? {},
      pages: parsed.pages ?? {},
      attachments: parsed.attachments ?? {},
    }
  } catch {
    return {
      profile: undefined as unknown as MigrationMap["profile"],
      collections: {},
      pages: {},
      attachments: {},
    }
  }
}

async function saveMap(p: string, map: MigrationMap): Promise<void> {
  await writeFile(p, JSON.stringify(map, null, 2), "utf8")
}

function log(msg: string) {
  process.stdout.write(`${msg}\n`)
}
function logErr(msg: string) {
  process.stderr.write(`${msg}\n`)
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
