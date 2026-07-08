import "dotenv/config"
import { DocmostClient } from "../docmost-client.js"

const baseUrl = requireEnv("DOCMOST_BASE_URL")
const email = requireEnv("DOCMOST_EMAIL")
const password = requireEnv("DOCMOST_PASSWORD")
const pageId = process.argv[2]
if (!pageId) throw new Error("Usage: tsx src/check-content.ts <pageId>")

const client = new DocmostClient(baseUrl)
await client.login(email, password)
const page = await client.getPageContent({ pageId })
console.log(JSON.stringify(page, null, 2))

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}
