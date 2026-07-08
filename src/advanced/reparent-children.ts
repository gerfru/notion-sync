import "dotenv/config"
import { Client } from "@notionhq/client"
import { generateJitteredKeyBetween } from "fractional-indexing-jittered"
import { DocmostClient } from "../docmost-client.js"

// notion-downloader originally exported all real Notion sub-pages ("child_page"
// blocks) as flat children of the root page, without knowing they actually
// live nested inside specific toggle-heading sections. split-toggle-page.ts
// already rebuilt the toggle sections themselves as empty Docmost pages -
// this script moves the existing (already-imported) pages into their real
// parent section, matching Notion's true block structure.

const notionToken = requireEnv("NOTION_TOKEN")
const notionRootId = normalizeId(process.argv[2] ?? requireEnv("NOTION_PAGE_ID"))
const docmostRootId = process.argv[3] ?? requireEnv("DOCMOST_PARENT_PAGE_ID")

const notion = new Client({ auth: notionToken })
const docmost = new DocmostClient(requireEnv("DOCMOST_BASE_URL"))

function isToggleHeading(block: any): boolean {
  return (
    (block.type === "heading_1" || block.type === "heading_2" || block.type === "heading_3") &&
    block[block.type]?.is_toggleable === true
  )
}

function headingText(block: any): string {
  const rich = block[block.type]?.rich_text ?? []
  return rich
    .map((r: any) => r.plain_text)
    .join("")
    .trim()
}

async function listChildren(blockId: string): Promise<any[]> {
  const results: any[] = []
  let cursor: string | undefined
  do {
    const res = await notion.blocks.children.list({ block_id: blockId, start_cursor: cursor })
    results.push(...res.results)
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined
  } while (cursor)
  return results
}

interface ScanResult {
  childPages: string[]
  nestedToggles: Array<{ id: string; title: string }>
}

// Collects child_page titles and toggle-heading boundaries that belong
// directly to this section, descending through plain containers (columns
// etc.) but stopping at nested toggle headings.
async function scanSection(blockId: string): Promise<ScanResult> {
  const children = await listChildren(blockId)
  const result: ScanResult = { childPages: [], nestedToggles: [] }

  for (const block of children) {
    if (isToggleHeading(block)) {
      result.nestedToggles.push({ id: block.id, title: headingText(block) })
      continue
    }
    if (block.type === "child_page") {
      result.childPages.push(block.child_page.title)
      continue
    }
    if (block.has_children) {
      const sub = await scanSection(block.id)
      result.childPages.push(...sub.childPages)
      result.nestedToggles.push(...sub.nestedToggles)
    }
  }
  return result
}

async function processSection(notionBlockId: string, docmostPageId: string, titleToId: Map<string, string>) {
  const { childPages, nestedToggles } = await scanSection(notionBlockId)

  if (childPages.length > 0) {
    const { items: existingSiblings } = await docmost.listSidebarPages({ pageId: docmostPageId })
    let lastPosition =
      existingSiblings.length > 0 ? existingSiblings[existingSiblings.length - 1].position : null

    for (const title of childPages) {
      const existingId = titleToId.get(normalizeTitle(title))
      if (!existingId) {
        console.log(`WARNING: no existing Docmost page found for "${title}"`)
        continue
      }
      if (existingId === docmostPageId) continue
      const position = generateJitteredKeyBetween(lastPosition, null)
      await docmost.movePage({ pageId: existingId, parentPageId: docmostPageId, position })
      lastPosition = position
      console.log(`Moved "${title}" -> under ${docmostPageId}`)
    }
  }

  if (nestedToggles.length === 0) return
  const { items } = await docmost.listSidebarPages({ pageId: docmostPageId })
  const childSectionByTitle = new Map(items.map((i) => [i.title, i.id]))

  for (const toggle of nestedToggles) {
    const childDocmostId = childSectionByTitle.get(toggle.title)
    if (!childDocmostId) {
      console.log(`WARNING: no Docmost section page found for toggle "${toggle.title}"`)
      continue
    }
    await processSection(toggle.id, childDocmostId, titleToId)
  }
}

// Collects title -> id for every page in the subtree, not just direct
// children - needed because re-running this script after a partial success
// finds already-moved pages nested under their new section, not flat anymore.
async function collectAllTitles(pageId: string, out: Map<string, string>): Promise<void> {
  const { items } = await docmost.listSidebarPages({ pageId })
  for (const item of items) {
    out.set(normalizeTitle(item.title), item.id)
    if (item.hasChildren) await collectAllTitles(item.id, out)
  }
}

async function main() {
  await docmost.login(requireEnv("DOCMOST_EMAIL"), requireEnv("DOCMOST_PASSWORD"))

  const titleToId = new Map<string, string>()
  await collectAllTitles(docmostRootId, titleToId)

  await processSection(notionRootId, docmostRootId, titleToId)
  console.log("Done.")
}

// notion-downloader sanitizes filesystem-illegal characters (: ? / \ etc.) to
// "-" when deriving page titles from Notion's raw text, so match loosely.
function normalizeTitle(title: string): string {
  return title
    .trim()
    .replace(/[<>:"/\\|?*]/g, "-")
    .replace(/\s+/g, " ")
}

function normalizeId(id: string): string {
  return id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")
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
