import "dotenv/config"
import { Client } from "@notionhq/client"

const token = requireEnv("NOTION_TOKEN")
const rootId = process.argv[2] ?? "a624d9c6095d45439bd94dd7315809db"

const notion = new Client({ auth: token })
const blockTypeCounts = new Map<string, number>()

async function listChildren(blockId: string) {
  const results: any[] = []
  let cursor: string | undefined
  do {
    const res = await notion.blocks.children.list({ block_id: blockId, start_cursor: cursor })
    results.push(...res.results)
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined
  } while (cursor)
  return results
}

function headingText(block: any): string {
  const type = block.type
  const rich = block[type]?.rich_text ?? []
  return rich.map((r: any) => r.plain_text).join("")
}

function isToggleHeading(block: any): boolean {
  return (
    (block.type === "heading_1" || block.type === "heading_2" || block.type === "heading_3") &&
    block[block.type]?.is_toggleable === true
  )
}

async function walk(blockId: string, depth: number) {
  const children = await listChildren(blockId)
  for (const block of children) {
    blockTypeCounts.set(block.type, (blockTypeCounts.get(block.type) ?? 0) + 1)
    if (isToggleHeading(block)) {
      console.log(`${"  ".repeat(depth)}[TOGGLE ${block.type}] ${headingText(block)} (${block.id})`)
      if (block.has_children) await walk(block.id, depth + 1)
    } else if (block.has_children && depth < 3) {
      // descend into non-toggle containers too (e.g. regular toggle blocks, columns) to see what's nested
      await walk(block.id, depth + 1)
    }
  }
}

await walk(rootId.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"), 0)

console.log("\nBlock type counts:")
for (const [type, count] of [...blockTypeCounts.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${type}: ${count}`)
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}
