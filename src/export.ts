import "dotenv/config"
import { spawnSync } from "node:child_process"
import { mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"

const token = requireEnv("NOTION_TOKEN")
const rootIds = [...splitIds(process.env.NOTION_ROOT_PAGE_IDS), ...splitIds(process.env.NOTION_ROOT_DB_IDS)]
if (rootIds.length === 0) {
  throw new Error("Set NOTION_ROOT_PAGE_IDS and/or NOTION_ROOT_DB_IDS in .env")
}
const exportDir = process.env.EXPORT_DIR ?? "./export"

for (const rootId of rootIds) {
  const targetDir = path.resolve(exportDir, rootId)
  // notion-downloader's asset cache can go stale relative to the "content"
  // output tree (e.g. after the output-path bug above was fixed): it sees
  // assets as already cached and skips re-copying them into content/, leaving
  // broken image/file links. Forcing a clean pull avoids that class of bug.
  await rm(targetDir, { recursive: true, force: true })
  await mkdir(targetDir, { recursive: true })

  // The `pull` CLI's --root-page/--root-is-db flags don't reliably map to the
  // schema field the tool actually reads (`rootId`) - writing the config file
  // directly is the documented-working path.
  await writeFile(
    path.join(targetDir, "downloader.json"),
    JSON.stringify(
      {
        notionToken: token,
        rootId,
        rootObjectType: "auto",
      },
      null,
      2,
    ),
  )

  console.log(`Pulling Notion root ${rootId} -> ${targetDir}`)
  // notion-downloader resolves its "./content" output path against the actual
  // OS working directory of the process, not the --cwd flag (confirmed by
  // testing - the flag only affects config/cache discovery). Setting the
  // child process's cwd is what actually isolates output per root.
  const result = spawnSync("npx", ["notion-downloader", "pull", "--log-level", "info"], {
    stdio: "inherit",
    shell: true,
    cwd: targetDir,
  })
  if (result.status !== 0) {
    throw new Error(`notion-downloader pull failed for root ${rootId} (exit ${result.status})`)
  }
}

function splitIds(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required env var ${name}`)
  return value
}
