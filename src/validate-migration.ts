import "dotenv/config"
import { createHash } from "node:crypto"
import { readFile, readdir, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Agent, fetch as undiciFetch } from "undici"
import { type OutlineDocNode, OutlineClient } from "./outline-client.js"
import { SYNTHETIC_PAGES } from "./synthetic-fixtures.js"
import { contentCoverage, externalUrls, structuralCounts } from "./transform.js"

// Phase 2, step 5: read-only validation of the test migration. Compares the
// Outline target against the migration id-map and the source archive. Writes
// validation-report.{json,md} and exits non-zero if any check fails.

interface MapEntry {
  outlineId: string
  title: string
  url?: string
  parentKey: string | null
  order: number
  contentSynced?: boolean
}
interface MigrationMap {
  collections: Record<string, string>
  pages: Record<string, MapEntry>
}

interface Check {
  name: string
  pass: boolean
  detail: string
}

const ATT_URL_RE = /\/api\/attachments\.redirect\?id=[A-Za-z0-9-]+/g

async function main() {
  const mapPath = path.resolve(argValue("--map") ?? "./migration-map.json")
  const collectionName = argValue("--collection") ?? "Migration-Test"
  const map: MigrationMap = JSON.parse(await readFile(mapPath, "utf8"))
  const outline = new OutlineClient(requireEnv("OUTLINE_BASE_URL"), requireEnv("OUTLINE_API_KEY"))

  const collectionId =
    map.collections[collectionName] ??
    (await outline.listCollections()).data.find((c) => c.name === collectionName)?.id
  if (!collectionId) throw new Error(`Collection "${collectionName}" not found`)

  const archiveShas = await loadArchiveShas()
  const archiveMd = await loadArchiveMarkdown()
  const checks: Check[] = []
  const manualReview: string[] = []

  const entries = Object.entries(map.pages)
  const byOutlineId = new Map(entries.map(([k, e]) => [e.outlineId, { key: k, ...e }]))

  // Fetch every mapped document.
  const docs = new Map<string, { id: string; title: string; text: string; parentDocumentId: string | null }>()
  let fetchFailures = 0
  for (const [, e] of entries) {
    try {
      docs.set(e.outlineId, await outline.getDocument(e.outlineId))
    } catch {
      fetchFailures++
    }
  }

  // 1. Completeness: every mapped document exists.
  checks.push({
    name: "mapped documents exist",
    pass: fetchFailures === 0,
    detail: `${docs.size}/${entries.length} fetched, ${fetchFailures} missing`,
  })

  // 2. Parent-child relationships.
  let parentOk = 0
  let parentBad = 0
  for (const [, e] of entries) {
    const doc = docs.get(e.outlineId)
    if (!doc) continue
    const expectedParent = e.parentKey ? (map.pages[e.parentKey]?.outlineId ?? null) : null
    if ((doc.parentDocumentId ?? null) === (expectedParent ?? null)) parentOk++
    else parentBad++
  }
  checks.push({
    name: "parent-child relationships",
    pass: parentBad === 0,
    detail: `${parentOk} correct, ${parentBad} mismatched`,
  })

  // 3. Sibling order matches source order.
  const structure = await outline.collectionStructure(collectionId)
  let orderBad = 0
  const checkOrder = (nodes: OutlineDocNode[]) => {
    const orders = nodes.map((n) => byOutlineId.get(n.id)?.order ?? -1).filter((o) => o >= 0)
    for (let i = 1; i < orders.length; i++) if (orders[i] < orders[i - 1]) orderBad++
    for (const n of nodes) checkOrder(n.children ?? [])
  }
  checkOrder(structure)
  checks.push({
    name: "sibling order preserved",
    pass: orderBad === 0,
    detail: orderBad === 0 ? "all sibling groups in source order" : `${orderBad} out-of-order siblings`,
  })

  // 4. Content present + no residual Docmost file references.
  const docHost = new URL(requireEnv("DOCMOST_BASE_URL")).host
  let emptyContent = 0
  let fileRefs = 0
  let hostMentions = 0
  for (const [key, e] of entries) {
    const doc = docs.get(e.outlineId)
    if (!doc) continue
    // Empty target is only a problem if the SOURCE page had content (many
    // Docmost container/folder pages are legitimately empty).
    const source = sourceMarkdownFor(key, archiveMd)
    const sourceEmpty = source !== undefined && source.trim().length === 0
    if (e.contentSynced && doc.text.trim().length === 0 && !sourceEmpty) {
      emptyContent++
      manualReview.push(`Unexpectedly empty (source had content): "${e.title}"`)
    }
    // Un-migrated attachment references are a hard failure.
    if (doc.text.includes("/api/files/")) {
      fileRefs++
      manualReview.push(`Residual Docmost /api/files reference in "${e.title}" (${doc.id})`)
    }
    // Literal host mentions (e.g. in a tutorial's code/text) are preserved
    // content, not broken links - advisory only.
    if (doc.text.includes(docHost)) hostMentions++
  }
  checks.push({
    name: "content present (synced docs non-empty vs source)",
    pass: emptyContent === 0,
    detail: `${emptyContent} docs empty despite non-empty source`,
  })
  checks.push({
    name: "no residual Docmost /api/files references",
    pass: fileRefs === 0,
    detail: `${fileRefs} docs still reference /api/files`,
  })
  checks.push({
    name: "docmost host mentions are preserved text (advisory)",
    pass: true,
    detail: `${hostMentions} doc(s) literally mention ${docHost} (verbatim content)`,
  })

  // 5. Internal links resolved (no leftover #unresolved markers).
  let unresolved = 0
  for (const doc of docs.values()) {
    unresolved += (doc.text.match(/\(#unresolved\)|\]\(#unresolved\)/g) ?? []).length
  }
  checks.push({
    name: "internal links resolved",
    pass: unresolved === 0,
    detail: `${unresolved} unresolved link markers`,
  })

  // 6. Attachments reachable + byte-identical to an archived source file.
  const attUrls = new Set<string>()
  for (const doc of docs.values()) for (const u of doc.text.match(ATT_URL_RE) ?? []) attUrls.add(u)
  let attReachable = 0
  let attUnreachable = 0
  let attChecksumOk = 0
  let attChecksumMiss = 0
  for (const rel of attUrls) {
    const buf = await fetchOutline(rel)
    if (!buf) {
      attUnreachable++
      continue
    }
    attReachable++
    const sha = createHash("sha256").update(buf).digest("hex")
    if (archiveShas.size === 0) continue
    if (archiveShas.has(sha)) attChecksumOk++
    else {
      attChecksumMiss++
      manualReview.push(`Attachment ${rel} has no matching source checksum`)
    }
  }
  checks.push({
    name: "migrated attachments reachable",
    pass: attUnreachable === 0,
    detail: `${attReachable} reachable, ${attUnreachable} unreachable`,
  })
  checks.push({
    name: "attachment bytes match source (SHA-256)",
    pass: attChecksumMiss === 0,
    detail:
      archiveShas.size === 0
        ? "skipped (no archive checksums found)"
        : `${attChecksumOk} match, ${attChecksumMiss} mismatched`,
  })

  // 7. No remaining attachment gaps. Production acceptance (hardened): a
  //    flagged missing attachment is a FAILED criterion.
  let gapMarkers = 0
  let placeholders = 0
  for (const doc of docs.values()) {
    if (doc.text.includes("Nicht migrierte Anhänge")) {
      gapMarkers++
      manualReview.push(`Attachment gap still present: "${doc.title}"`)
    }
    placeholders += (doc.text.match(/about:blank#not-migrated/g) ?? []).length
  }
  checks.push({
    name: "no remaining attachment gaps",
    pass: gapMarkers === 0 && placeholders === 0,
    detail: `${gapMarkers} gap notice(s), ${placeholders} unresolved attachment placeholder(s)`,
  })

  // 7b. Content completeness via reformatting-tolerant token coverage against
  //     the source (archive markdown for Docmost pages, fixtures for synthetic).
  const COVERAGE_MIN = 0.9
  let covChecked = 0
  let covBelow = 0
  let covMin = 1
  for (const [key, e] of entries) {
    const doc = docs.get(e.outlineId)
    if (!doc) continue
    const source = sourceMarkdownFor(key, archiveMd)
    if (source === undefined) continue
    const cov = contentCoverage(source, doc.text)
    covChecked++
    covMin = Math.min(covMin, cov)
    if (cov < COVERAGE_MIN) {
      covBelow++
      manualReview.push(`Low content coverage ${(cov * 100).toFixed(1)}% for "${e.title}"`)
    }
  }
  checks.push({
    name: "content completeness (token coverage ≥ 90%)",
    pass: covBelow === 0,
    detail:
      covChecked === 0
        ? "skipped (no source available)"
        : `${covChecked} checked, min ${(covMin * 100).toFixed(1)}%, ${covBelow} below`,
  })

  // 7c. Structural integrity beyond tokens: external links must survive
  //     unchanged (hard), raw collapsible HTML tags must be gone from the target
  //     (hard), and structure-bearing element counts must not drop (advisory,
  //     since Outline re-serializes markdown).
  let urlMissing = 0
  let htmlResidual = 0
  let structuralLossPages = 0
  for (const [key, e] of entries) {
    const doc = docs.get(e.outlineId)
    if (!doc) continue
    htmlResidual += structuralCounts(doc.text).detailsTags
    const source = sourceMarkdownFor(key, archiveMd)
    if (source === undefined) continue
    const srcUrls = externalUrls(source, docHost)
    const tgtUrls = externalUrls(doc.text, docHost)
    for (const u of srcUrls) if (!tgtUrls.has(u)) urlMissing++
    const sc = structuralCounts(source)
    const tc = structuralCounts(doc.text)
    const losses: string[] = []
    if (tc.codeFences < sc.codeFences) losses.push(`code ${sc.codeFences}->${tc.codeFences}`)
    if (tc.taskItems < sc.taskItems) losses.push(`tasks ${sc.taskItems}->${tc.taskItems}`)
    if (tc.tableRows < sc.tableRows) losses.push(`tableRows ${sc.tableRows}->${tc.tableRows}`)
    if (tc.mathMarkers < sc.mathMarkers) losses.push(`math ${sc.mathMarkers}->${tc.mathMarkers}`)
    if (tc.numbers < sc.numbers) losses.push(`numbers ${sc.numbers}->${tc.numbers}`)
    if (losses.length) {
      structuralLossPages++
      manualReview.push(`Structural delta in "${e.title}": ${losses.join(", ")}`)
    }
  }
  checks.push({
    name: "external links preserved",
    pass: urlMissing === 0,
    detail: `${urlMissing} external URL(s) missing in target`,
  })
  checks.push({
    name: "no raw collapsible HTML tags in target",
    pass: htmlResidual === 0,
    detail: `${htmlResidual} <details>/<summary> tag(s) remain`,
  })
  checks.push({
    name: "structure-bearing elements not reduced (advisory)",
    pass: true,
    detail:
      structuralLossPages === 0
        ? "no reductions detected"
        : `${structuralLossPages} page(s) with count reductions (see manual review)`,
  })

  // 8. Target collection is private.
  const col = await outline.collectionInfo(collectionId)
  const isPrivate = (col.permission ?? null) === null && col.sharing !== true
  checks.push({
    name: "target collection is private",
    pass: isPrivate,
    detail: `permission=${String(col.permission)}, sharing=${String(col.sharing)}`,
  })

  // 9. Idempotency proxy: all mapped docs content-synced (a re-run creates none).
  const notSynced = entries.filter(([, e]) => !e.contentSynced).length
  checks.push({
    name: "all mapped documents content-synced (idempotency proxy)",
    pass: notSynced === 0,
    detail: `${notSynced} not yet synced`,
  })

  // Manual visual review list: deep pages, the largest page, unicode, gaps.
  for (const [, e] of entries) {
    const doc = docs.get(e.outlineId)
    if (!doc) continue
    if (doc.text.length > 100_000)
      manualReview.push(`Large page visual check: "${e.title}" (${doc.text.length} chars)`)
    if (doc.text.includes("Nicht migrierte Anhänge"))
      manualReview.push(`Attachment gap visual check: "${e.title}"`)
  }

  const allPass = checks.every((c) => c.pass)
  const report = {
    collection: collectionName,
    collectionId,
    generatedAt: new Date().toISOString(),
    allPass,
    checks,
    manualReview,
  }
  await writeFile(path.resolve("./validation-report.json"), JSON.stringify(report, null, 2))
  await writeFile(path.resolve("./validation-report.md"), renderMd(report))

  for (const c of checks) process.stdout.write(`${c.pass ? "PASS" : "FAIL"}  ${c.name} — ${c.detail}\n`)
  process.stdout.write(
    `\n${allPass ? "ALL CHECKS PASSED" : "SOME CHECKS FAILED"}. Manual-review items: ${manualReview.length}\n`,
  )
  if (!allPass) process.exitCode = 1
}

function renderMd(r: {
  collection: string
  allPass: boolean
  checks: Check[]
  manualReview: string[]
}): string {
  const rows = r.checks.map((c) => `| ${c.pass ? "✅" : "❌"} | ${c.name} | ${c.detail} |`).join("\n")
  const manual = r.manualReview.length ? r.manualReview.map((m) => `- ${m}`).join("\n") : "- (none)"
  return `# Validation – ${r.collection}\n\nOverall: ${r.allPass ? "✅ PASS" : "❌ FAIL"}\n\n| | Check | Detail |\n|---|---|---|\n${rows}\n\n## Manual visual review\n\n${manual}\n`
}

async function loadArchiveShas(): Promise<Set<string>> {
  const base = process.env.ARCHIVE_DIR || path.join(os.homedir(), "notion-sync-archive")
  const shas = new Set<string>()
  try {
    const dir = path.join(base, "docmost")
    const stamps = (await readdir(dir)).sort().reverse()
    if (stamps.length === 0) return shas
    const manifest = JSON.parse(await readFile(path.join(dir, stamps[0], "manifest.json"), "utf8"))
    for (const a of manifest.attachments ?? []) if (a.sha256) shas.add(a.sha256)
  } catch {
    /* no archive -> checksum check is skipped */
  }
  return shas
}

// Loads the archived source Markdown per Docmost page id from the latest archive.
async function loadArchiveMarkdown(): Promise<Map<string, string>> {
  const base = process.env.ARCHIVE_DIR || path.join(os.homedir(), "notion-sync-archive")
  const md = new Map<string, string>()
  try {
    const dir = path.join(base, "docmost")
    const stamps = (await readdir(dir)).sort().reverse()
    if (stamps.length === 0) return md
    const pagesDir = path.join(dir, stamps[0], "pages")
    for (const f of await readdir(pagesDir)) {
      if (!f.endsWith(".md")) continue
      md.set(f.replace(/\.md$/, ""), await readFile(path.join(pagesDir, f), "utf8"))
    }
  } catch {
    /* no archive -> coverage check is skipped */
  }
  return md
}

// Source markdown for a map key: archived Docmost page, or synthetic fixture.
function sourceMarkdownFor(key: string, archiveMd: Map<string, string>): string | undefined {
  if (key.startsWith("docmost:")) return archiveMd.get(key.slice("docmost:".length))
  if (key.startsWith("syn:")) return SYNTHETIC_PAGES.find((p) => p.key === key.slice("syn:".length))?.markdown
  return undefined
}

let dispatcher: Agent | undefined
async function fetchOutline(relPath: string): Promise<Buffer | null> {
  if (!dispatcher && process.env.OUTLINE_CA_CERT_PATH) {
    dispatcher = new Agent({
      connect: { ca: await readFile(path.resolve(process.env.OUTLINE_CA_CERT_PATH), "utf8") },
    })
  }
  const base = requireEnv("OUTLINE_BASE_URL").replace(/\/$/, "")
  const res = await undiciFetch(`${base}${relPath}`, {
    headers: { Authorization: `Bearer ${requireEnv("OUTLINE_API_KEY")}` },
    dispatcher,
  })
  if (!res.ok) return null
  return Buffer.from(await res.arrayBuffer())
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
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
