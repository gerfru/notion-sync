# Docmost → Outline (technical reference)

Migrates a self-hosted Docmost wiki into [Outline](https://www.getoutline.com)
via both systems' APIs: one Docmost **space** → one private Outline
**collection**, full hierarchy and sibling order preserved. It reuses the
existing `DocmostClient` and the shared TLS/CA handling.

The sections below distinguish **tested** behaviour, **technical limitations**,
and **assumptions**.

## Components

| File | Role |
|---|---|
| `src/docmost-client.ts` | Docmost API client (session cookie, read + the Notion-import writes) |
| `src/outline-client.ts` | Outline API client (reads + migration writes, retry/backoff) |
| `src/docmost-tree.ts` | recursive, order-preserving space-tree walk |
| `src/transform.ts` | pure transform/mapping helpers (unit-tested) |
| `src/inventory.ts` | read-only stocktake of both systems |
| `src/archive.ts` | read-only source archive with checksums |
| `src/migrate-to-outline.ts` | the migrator (dry-run default) |
| `src/validate-migration.ts` | post-migration validation |

## Page hierarchy & pagination (tested)

`walkSpaceTree` (`src/docmost-tree.ts`) walks a space depth-first, parent before
child. Docmost paginates with a `cursor` request parameter plus
`meta.nextCursor`/`meta.hasNextPage` (verified empirically; `page`/`nextCursor`
parameters do **not** advance). Every level follows the cursor so no page is
missed.

## Page order preservation (tested + technical limit)

Siblings are sorted by Docmost's fractional-index `position` string. Outline
inserts each newly created document at the **top** of its sibling group and the
restricted token cannot call `documents.move`, so the migrator creates siblings
in **reverse source order** so they land in source order in the sidebar.
Limitation: documents created in a later *resume* run are prepended and can end
up out of order; reposition them manually in the UI.

## Markdown transformation (tested)

Content is migrated as Markdown (`pages/info` with `format=markdown`). Pure
helpers in `src/transform.ts`:

- `convertDetailsSummary` — converts Docmost `<details>/<summary>` collapsible
  blocks to Markdown headings (Outline 1.14.1 has no collapsible node creatable
  via the `text` API). Heading level reflects nesting depth; structural tags are
  removed; content, emojis and order are preserved; fenced and inline code are
  protected so tags inside code examples are never altered.
- `clampTitle` — Outline enforces a 100-character title limit; longer titles are
  clamped by code point (never cutting a multi-byte character).
- `rewriteInternalLinks` — rewrites same-host / `/p/<slug>` Docmost page links
  (and synthetic `{{link:<key>}}` fixture tokens) to the target document URL;
  leaves external links untouched; counts unresolved references. (No internal
  page links were present in the validated source; the logic is unit-tested.)

## Attachments (tested)

`assetUrls` extracts distinct `/api/files/<id>/<name>` references (the regex
excludes `] [ (` so a match never runs across a Markdown `](` boundary — some
pages use a file path as the link *label*). Each attachment is downloaded from
Docmost and uploaded to Outline via the two-step flow:

1. `attachments.create` (bearer auth) reserves the record and returns a signed
   form + `uploadUrl`.
2. the bytes are POSTed to `uploadUrl` **without** the bearer token — the form's
   `sig` authorizes the upload (sending the API key there is rejected).

The returned `/api/attachments.redirect?id=…` URL replaces the Docmost reference.
Uploaded attachments are recorded in the id-map and **reused** on later runs (no
duplicate uploads).

## Upload limits & deferred transfer (tested)

Outline rejects files above `FILE_STORAGE_UPLOAD_MAX_SIZE`. A per-attachment
failure (or a `--max-upload-bytes` pre-flight skip) does **not** abort the page
or drop data: the reference is replaced with a visible marker, a notice is
appended, and the gap is recorded in `migration-report.json`. After raising the
server limit, re-running `migrate --execute` uploads the deferred files and
removes the notice automatically — already-uploaded attachments are reused, so
there are no duplicates.

## Integrity (SHA-256) (tested)

`archive.ts` stores a SHA-256 for every source attachment; the migrator stores
the SHA-256 of each uploaded file in the id-map; `validate-migration.ts`
re-downloads each Outline attachment and checks its SHA-256 against the source
set. In the validated run all 195/195 attachments were byte-identical.

## Drift detection & forced sync (tested logic)

Each page's Docmost `updatedAt` is stored at sync time. On a later run the
migrator compares it with the current value (`hasDrifted`) and re-syncs changed
pages. `--force` re-syncs selected pages regardless (useful after content-logic
changes). Live drift was not exercised (the source must not be modified); the
comparison is unit-tested.

## Retry, backoff & rate limits (tested)

`OutlineClient` retries `429`/`5xx` with exponential backoff, honouring a
`Retry-After` header; other `4xx` are returned to the caller. No rate-limit
headers were observed on reads, but writes are throttled defensively.

## Private target collections (tested)

Collections are created with `permission: null` (no default member access) and
`sharing: false` (no public share links), so migration never widens access.
Validation asserts both.

## Archiving metadata & version history (tested)

`archive.ts` captures, per page: Markdown, ProseMirror JSON, metadata
(author ids, timestamps, permissions, parent, position), and the full
version-history **content** (via `pages/history/info`, param `historyId`), plus
every attachment's bytes/size/SHA-256. Output is a timestamped snapshot outside
the repo (`$ARCHIVE_DIR`, default `~/notion-sync-archive`) with `manifest.json`
and `checksums.sha256`, files `chmod 600`, directories `700`. Version history is
**archived only**, not recreated in Outline.

## Validation & manual review (tested)

`validate-migration.ts` runs the checks listed in the README and writes
`validation-report.{json,md}`. Hard checks fail the run; advisory checks (host
mentions, structural count deltas) and large/complex pages are listed for manual
visual review. Token coverage alone is explicitly treated as insufficient, so
structural checks (external-URL subset, code/table/task/math/number counts, raw
HTML tags) are included.

## Known limitations

See the README's [Known limitations](../README.md#known-limitations--possible-data-loss).
Migration completeness/fidelity is **not guaranteed**; keep an independent source
backup and review the result.
