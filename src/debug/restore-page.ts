import "dotenv/config"
import { DocmostClient } from "../docmost-client.js"

const client = new DocmostClient(requireEnv("DOCMOST_BASE_URL"))
await client.login(requireEnv("DOCMOST_EMAIL"), requireEnv("DOCMOST_PASSWORD"))
const pageId = process.argv[2]
if (!pageId) throw new Error("Usage: tsx src/debug/restore-page.ts <pageId>")
await client.restorePage({ pageId })
console.log("Restored", pageId)

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}
