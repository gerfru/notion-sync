import "dotenv/config"
import { DocmostClient } from "../docmost-client.js"

const client = new DocmostClient(requireEnv("DOCMOST_BASE_URL"))
await client.login(requireEnv("DOCMOST_EMAIL"), requireEnv("DOCMOST_PASSWORD"))

const rootId = process.argv[2]

async function printTree(pageId: string | undefined, spaceId: string | undefined, depth: number) {
  const { items } = await client.listSidebarPages({ pageId, spaceId })
  for (const item of items) {
    console.log(`${"  ".repeat(depth)}- ${item.title}`)
    if (item.hasChildren) {
      await printTree(item.id, undefined, depth + 1)
    }
  }
}

if (rootId) {
  const info = await client.getPageContent({ pageId: rootId })
  console.log(info.title)
  await printTree(rootId, undefined, 1)
} else {
  await printTree(undefined, requireEnv("DOCMOST_SPACE_ID"), 0)
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}
