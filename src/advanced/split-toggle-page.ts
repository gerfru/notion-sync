import "dotenv/config"
import { Client } from "@notionhq/client"
import { NotionToMarkdown } from "notion-to-md"
import { DocmostClient } from "../docmost-client.js"

// Reconstructs the real Notion toggle-heading hierarchy for a single page,
// which notion-downloader flattens into one giant markdown file (toggle
// headings and child pages both get inlined by notion-to-md by default).
// Each toggle heading (heading_1/2/3 with is_toggleable) becomes its own
// Docmost sub-page, recursively, matching Notion's actual nesting.

const notionToken = requireEnv("NOTION_TOKEN")
const notionRootId = normalizeId(process.argv[2] ?? requireEnv("NOTION_PAGE_ID"))
const docmostParentId = process.argv[3] ?? requireEnv("DOCMOST_PARENT_PAGE_ID")
const spaceId = requireEnv("DOCMOST_SPACE_ID")

const notion = new Client({ auth: notionToken })
const docmost = new DocmostClient(requireEnv("DOCMOST_BASE_URL"))

interface ToggleRef {
  id: string
  title: string
}

async function main() {
  await docmost.login(requireEnv("DOCMOST_EMAIL"), requireEnv("DOCMOST_PASSWORD"))

  console.log(`Rebuilding toggle-heading tree for Notion page ${notionRootId}`)
  await processSection(notionRootId, docmostParentId)
  console.log("Done.")
}

// Converts one section's own (non-toggle, non-child-page) content, pushes it
// to the given Docmost page, then recurses into any nested toggle headings
// discovered during conversion, creating a child Docmost page for each.
async function processSection(notionBlockId: string, docmostPageId: string): Promise<void> {
  const nested: ToggleRef[] = []
  const n2m = buildConverter(nested)

  const mdBlocks = await n2m.pageToMarkdown(notionBlockId)
  const mdString = n2m.toMarkdownString(mdBlocks)
  let markdown = (mdString.parent ?? "").trim()

  if (markdown) {
    markdown = await uploadNotionImages(docmostPageId, markdown)
    await docmost.updatePageContent({ pageId: docmostPageId, markdown })
  }
  console.log(`Synced content for Docmost page ${docmostPageId} (${nested.length} nested sections found)`)

  for (const ref of nested) {
    const child = await docmost.createPage({ spaceId, parentPageId: docmostPageId, title: ref.title })
    console.log(`Created "${ref.title}" -> ${child.id}`)
    await processSection(ref.id, child.id)
  }
}

function buildConverter(discovered: ToggleRef[]): NotionToMarkdown {
  const n2m = new NotionToMarkdown({
    notionClient: notion,
    config: { parseChildPages: true, separateChildPage: false },
  })

  for (const type of ["heading_1", "heading_2", "heading_3"] as const) {
    n2m.setCustomTransformer(type, (block: any) => {
      const isToggle = block[type]?.is_toggleable === true
      if (!isToggle) return false // fall back to default rendering
      const title = (block[type].rich_text ?? [])
        .map((r: any) => r.plain_text)
        .join("")
        .trim()
      discovered.push({ id: block.id, title: title || "Untitled" })
      return "" // exclude from parent content - becomes its own page
    })
  }

  // child_page blocks were already exported as separate files/pages by
  // notion-downloader's own run - don't inline them here too.
  n2m.setCustomTransformer("child_page", () => "")

  return n2m
}

// Notion-hosted images are signed S3 URLs that expire - download and
// re-upload them to Docmost like the rest of the pipeline does.
async function uploadNotionImages(pageId: string, markdown: string): Promise<string> {
  const pattern = /!\[([^\]]*)\]\((https:\/\/[^)]+)\)/g
  const replacements: Array<{ original: string; replacement: string }> = []

  for (const match of markdown.matchAll(pattern)) {
    const [full, label, url] = match
    if (!/amazonaws\.com|notion-static\.com|prod-files-secure/.test(url)) continue

    const res = await fetch(url)
    if (!res.ok) continue
    const buffer = Buffer.from(await res.arrayBuffer())
    const fileName = decodeURIComponent(new URL(url).pathname.split("/").pop() || "image.png")

    const uploaded = await docmost.uploadFileBuffer({ pageId, fileName, fileBuffer: buffer })
    const newTarget = `/api/files/${uploaded.id}/${encodeURIComponent(uploaded.fileName)}`
    replacements.push({ original: full, replacement: `![${label}](${newTarget})` })
  }

  let result = markdown
  for (const { original, replacement } of replacements) {
    result = result.replaceAll(original, replacement)
  }
  return result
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
