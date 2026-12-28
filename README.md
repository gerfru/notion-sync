# notion-sync

CLI tooling to migrate content **between self-hosted knowledge platforms and
Notion**, preserving page hierarchy, ordering, formatting and attachments.

Two migration paths are implemented:

| Path | Status | Transport |
|---|---|---|
| **Notion → Docmost** | implemented | Notion API export → Docmost API import |
| **Docmost → Outline** | implemented, validated on a real workspace | Docmost API → Outline API |

> ⚠️ Migration fidelity is **not guaranteed**. Both paths preserve as much as the
> target platform's API allows and surface the rest (see
> [Known limitations](#known-limitations--possible-data-loss)). Always keep an
> independent backup of the source and review the result before switching over.

## Feature matrix

| Capability | Notion → Docmost | Docmost → Outline |
|---|---|---|
| Full page hierarchy | ✅ | ✅ |
| Sibling order preserved | ⬜ (export order) | ✅ |
| Markdown content | ✅ | ✅ |
| Images & file attachments | ✅ | ✅ |
| Internal-link rewriting | ✅ | ✅ (none present in test data; logic unit-tested) |
| `<details>/<summary>` → headings | — | ✅ |
| Over-long title handling | — | ✅ (clamped to 100 chars) |
| Read-only inventory | — | ✅ |
| Read-only source archive + SHA-256 | — | ✅ |
| Dry-run by default | ⬜ | ✅ |
| Resumable / idempotent | ✅ (`sync-map.json`) | ✅ (`migration-map*.json`) |
| Test/production profile isolation | — | ✅ |
| Automated validation | — | ✅ |
| Retry / backoff / rate-limit handling | — | ✅ |

## Migration flow (Docmost → Outline)

```mermaid
flowchart LR
  A[Docmost API] -->|read-only| B[inventory]
  A -->|read-only| C[archive + SHA-256]
  A --> D[migrate]
  D -->|dry-run default| E{plan only}
  D -->|--execute| F[Outline API]
  F --> G[validate]
  G -->|re-dry-run = 0 changes| H[done]
```

## Prerequisites & installation

- Node.js 20+ (tested on Node 24)
- `npm install`
- Network access to the source/target instances (e.g. over Tailscale/VPN)

```bash
npm install
cp .env.example .env   # then fill in the values you need (see below)
```

## Quick start

```bash
# Notion -> Docmost
npm run export                 # pull Notion roots to ./export/<rootId>/content
npm run import                 # create/update Docmost pages, writes sync-map.json

# Docmost -> Outline
npm run inventory                                   # read-only stocktake of both systems
npm run archive                                     # read-only source backup (outside the repo)
npm run migrate -- --collection "<name>"            # DRY-RUN (default, no writes)
npm run migrate -- --production --collection "<name>" --execute   # real migration
npm run validate -- --production --collection "<name>" --map ./migration-map.prod.json
```

## Configuration (`.env`)

See [`.env.example`](.env.example). Only set what the path you use needs.

| Variable | Used by | Purpose |
|---|---|---|
| `NOTION_TOKEN` | Notion→Docmost | Notion internal integration token |
| `NOTION_ROOT_PAGE_IDS` / `NOTION_ROOT_DB_IDS` | Notion→Docmost | comma-separated 32-char root ids (share each with the integration first) |
| `DOCMOST_BASE_URL` | both | Docmost base URL |
| `DOCMOST_EMAIL` / `DOCMOST_PASSWORD` | both | Docmost session login |
| `DOCMOST_SPACE_ID` | Notion→Docmost | target space UUID (run `npm run list-spaces`) |
| `DOCMOST_CA_CERT_PATH` | both | trust an internal/self-signed CA (see TLS below) |
| `EXPORT_DIR` | Notion→Docmost | local export folder (default `./export`) |
| `OUTLINE_BASE_URL` | Docmost→Outline | Outline base URL |
| `OUTLINE_API_KEY` | Docmost→Outline | restricted Outline API token |
| `OUTLINE_CA_CERT_PATH` | Docmost→Outline | trust an internal/self-signed CA |
| `ARCHIVE_DIR` | Docmost→Outline | archive root (default `~/notion-sync-archive`) |

## Authentication & required API permissions

- **Notion:** internal integration token; each root page/database must be
  explicitly shared with the integration.
- **Docmost:** email/password session login (the client logs in and reuses the
  session cookie). Read + write for the Notion→Docmost import; **read-only** for
  the Docmost→Outline inventory/archive/migration source.
- **Outline:** a restricted API token. Minimum scopes exercised by the code:
  - reads: `collections.list`, `collections.info`, `collections.documents`,
    `documents.list`, `documents.info`
  - writes: `collections.create`, `documents.create`, `documents.update`,
    `attachments.create` (+ the signed file upload to `/api/files.create`)
  - **not required** (and absent in the validated run): `documents.move`,
    `documents.delete`, `documents.import`, `fileOperations.*`, `users.*`,
    `groups.*`, `shares.*`, `auth.info`, `collections.update`.

## TLS & internal certificate authorities

TLS verification is **always on** — it is never disabled. For home-lab instances
behind an internal CA (Caddy/Traefik, etc.), point `DOCMOST_CA_CERT_PATH` /
`OUTLINE_CA_CERT_PATH` at the CA root certificate; the clients add it to a
dedicated `undici` dispatcher so only that CA is trusted in addition to the
system store.

## Inventory & archiving (read-only)

```bash
npm run inventory   # -> inventory-report.json + inventory-summary.md
npm run archive     # -> $ARCHIVE_DIR/docmost/<timestamp>/ (chmod 700/600)
```

- **Inventory** counts spaces/pages/attachments, max depth, history and comment
  totals, members, link and complex-block signals — no writes.
- **Archive** stores, per page, the Markdown + ProseMirror JSON + metadata, the
  version-history content, and every attachment's bytes, with a `manifest.json`,
  real sizes and SHA-256 checksums. It lives **outside** the repository and each
  run is a new timestamped snapshot (earlier ones are preserved).

## Dry-run & production migration

The migrator is **dry-run by default**. Writes require `--execute`.

```bash
# plan only (no writes)
npm run migrate -- --production --collection "General"
# execute
npm run migrate -- --production --collection "General" --execute
# resume (same command) — already-complete pages are skipped
```

Flags (`src/migrate-to-outline.ts`):

| Flag | Meaning |
|---|---|
| `--execute` | perform writes (otherwise plan only) |
| `--production` | production profile + default map `migration-map.prod.json` |
| `--collection <name>` | target collection (created **private** if missing) |
| `--space <id>` | Docmost space id (default: the first/only space) |
| `--only <id,id,...>` | migrate exactly these Docmost pages, flat |
| `--synthetic` | also migrate built-in fixtures (test only) |
| `--max-upload-bytes <n>` | client-side pre-flight skip for oversized files |
| `--force` | re-sync content of already-migrated pages |
| `--map <path>` | id-map file |

## Test migration & selective migration

Run against a **private test collection** first, with a small real subset plus
synthetic fixtures (deep nesting, internal links, Unicode/tables/code/math):

```bash
npm run migrate -- --only "<docmostPageId>,<docmostPageId>" --synthetic \
  --collection "Migration-Test" --execute
npm run validate -- --collection "Migration-Test"
```

Test-profile runs may only target the built-in test collection names; see
profile isolation below.

## Resuming interrupted migrations

Re-run the exact same command. The id-map is written after every create/sync, so
a resumed run creates nothing twice, retries only what failed, and continues
content/attachment sync where it left off. The migrator is also re-run to pick up
newly-permitted attachments after raising the Outline upload limit, and to
re-sync pages whose Docmost source changed (drift detection via stored
`updatedAt`).

## Idempotency & persistent id-mapping

`migration-map.json` / `migration-map.prod.json` (both gitignored) map each
Docmost page and attachment to its Outline id, and record `contentSynced`,
`attachmentsComplete`, `parentKey`, `order` and `sourceUpdatedAt`. A second run
plans **zero** changes. Delete the map to force a full re-migration into a new
(empty) collection.

## Test/production profile separation

Each run carries a `profile` (`test` by default, `production` with
`--production`), persisted in the map. The runner refuses to: run a production
migration into a test collection, run a test migration into a non-test
collection, or load a map created under the other profile. Separate default map
files keep test and production ids from ever mixing.

## Validation & error handling

```bash
npm run validate -- --production --collection "General" --map ./migration-map.prod.json
```

Writes `validation-report.{json,md}` and checks: every mapped document exists,
parent-child relationships, sibling order, content present vs source, no residual
`/api/files` references, internal links resolved, attachments reachable +
**SHA-256 identical to the source**, no remaining attachment gaps, token-coverage
completeness, external links preserved, no raw `<details>/<summary>` tags, target
collection private, and idempotency. A few checks are advisory (host mentions,
structural count deltas) and list items for manual visual review.

Per-attachment failures never abort a page or silently drop data: the file is
left with a visible "not migrated" notice and recorded in `migration-report.json`
for an explicit decision. Transient HTTP failures (429/5xx) are retried with
exponential backoff honouring `Retry-After`.

See [docs/docmost-to-outline.md](docs/docmost-to-outline.md) for the full
technical reference.

## Known limitations & possible data loss

Distinguish **tested behaviour**, **technical limits** and **assumptions**:

- **Attachment upload limit (technical):** Outline rejects files above
  `FILE_STORAGE_UPLOAD_MAX_SIZE`. Raise it on the server; oversized files are
  flagged, not dropped, and migrate on the next run.
- **Sibling ordering (technical):** Outline inserts new docs at the top of a
  sibling group and the token used here cannot call `documents.move`. The
  migrator compensates by creating siblings in reverse source order; pages
  created in a later resume run can end up out of order and must be repositioned
  manually.
- **Version history (by design):** archived separately (`npm run archive`), not
  recreated in Outline.
- **Comments (by design):** not migrated.
- **Authorship/timestamps (technical):** API-created documents are attributed to
  the API token's user.
- **Markdown re-serialization (assumption/observed):** Outline normalizes
  Markdown (tables, whitespace, escaping of characters such as `~`), so the
  target text can differ cosmetically from the source without content loss.
- **Member access (by design):** a private target collection grants no access to
  other source-space members; add them deliberately after migration.

A real single-workspace migration result is documented in
[docs/case-study.md](docs/case-study.md).

## Troubleshooting

- **`self signed certificate` / TLS errors:** set `DOCMOST_CA_CERT_PATH` /
  `OUTLINE_CA_CERT_PATH` to your internal CA root cert.
- **Outline `401/403` on a write:** the API token lacks the required scope (see
  permissions above).
- **`Document title must be 100 characters or less`:** handled automatically
  (titles are clamped); if you see it, update to the current code.
- **`this file is too large`:** raise `FILE_STORAGE_UPLOAD_MAX_SIZE` on Outline,
  then re-run `migrate --execute` to backfill.
- **Validation reports empty docs:** confirm the source page is actually empty
  (many Docmost container pages are).
- **`Collection "<name>" not found` in validate:** pass the matching `--map`
  (e.g. `--map ./migration-map.prod.json` for production).

## Development, tests & quality checks

```bash
npm test          # unit tests (node:test) for pure transform/mapping logic
npm run typecheck # tsc --noEmit
npm run lint      # biome
npm run format    # biome --write
```

No build step; scripts run via `tsx`. Pure, side-effect-free logic lives in
`src/transform.ts` and is covered by `src/transform.test.ts` (including
regression tests for title clamping and attachment-URL parsing).

## Docmost backup helper

`scripts/docmost-backup.sh` is a generic, infrastructure-agnostic backup script
for a Docker-Compose Docmost deployment (PostgreSQL `pg_dump` + file storage +
compose/APP_SECRET + image digest + SHA-256, with self-verification). Configure
it via environment variables — see the header comment. It never modifies Docmost
data.

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
