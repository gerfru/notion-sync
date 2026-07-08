import "dotenv/config"
import { DocmostClient } from "../docmost-client.js"

const baseUrl = requireEnv("DOCMOST_BASE_URL")
const email = requireEnv("DOCMOST_EMAIL")
const password = requireEnv("DOCMOST_PASSWORD")
const pageIds = process.argv.slice(2)
if (pageIds.length === 0) throw new Error("Usage: tsx src/cleanup-test.ts <pageId> [pageId...]")

const client = new DocmostClient(baseUrl)
await client.login(email, password)
for (const pageId of pageIds) {
  await client.deletePage({ pageId, permanentlyDelete: true })
  console.log(`Deleted page ${pageId}`)
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}
