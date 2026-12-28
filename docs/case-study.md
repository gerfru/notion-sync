# Case study: one validated Docmost → Outline migration

A single real-world migration run, reported as an anonymized practical test. No
source content, titles, domains or personal data are included. **This is one data
point, not a guarantee** of completeness or loss-free migration for other
workspaces.

## Source (Docmost)

| Metric | Value |
|---|---|
| Spaces | 1 (private) |
| Documents | 312 |
| Hierarchy depth | 6 levels |
| Attachments | 195 (~68.6 MB) |
| Version history entries | 592 (archived separately) |
| Comments | 0 |
| Space members | 2 |

## Result (Outline, private collection)

| Check | Result |
|---|---|
| Documents migrated | 312 / 312 |
| Attachments migrated | 195 / 195 |
| Attachment integrity (SHA-256 vs source) | 195 / 195 identical |
| Missing documents | 0 |
| Remaining attachment gaps | 0 |
| Residual `/api/files` references | 0 |
| Raw `<details>/<summary>` tags in target | 0 |
| Idempotent re-run | 0 planned changes |
| Target collection visibility | private (no access widening) |

## Cosmetic deviations (no data loss)

- **2 page titles clamped** to Outline's 100-character limit (full titles remain
  in the source and in the local archive).
- **1 sibling-order deviation**: two pages that initially failed (over-long
  titles) were created on the resume run and landed at the top of their sibling
  group (the API token cannot reorder). Repositioned manually.
- **1 page with low token coverage**: a developer/manifest page that used file
  paths as link labels; the labels were rewritten to Outline attachment URLs.
  The attachments themselves are present and byte-identical.
- **Markdown re-serialization** by Outline (table normalization, whitespace,
  escaping of characters such as `~`) — verified as formatting, not content loss.

## Process

Independent backup (PostgreSQL + file storage + config) verified before the run →
read-only inventory (no drift) → dry-run → single-pass production migration →
two in-flight bug fixes (title clamping, attachment-URL parsing) + resume →
validation → idempotent re-run with zero changes.
