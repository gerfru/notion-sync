import type { DocmostClient, DocmostSidebarPage } from "./docmost-client.js"

export interface TreeNode {
  id: string
  slugId?: string
  title: string
  parentPageId: string | null
  position: string
  depth: number
  hasChildren: boolean
  canEdit?: boolean
}

// Walks a Docmost space's full page tree depth-first, parent before child,
// siblings in Docmost's own `position` order (fractional-index strings sort
// lexicographically). Follows cursor pagination at every level so no page is
// missed. Read-only.
export async function walkSpaceTree(client: DocmostClient, spaceId: string): Promise<TreeNode[]> {
  const out: TreeNode[] = []

  async function level(
    parent: { spaceId?: string; pageId?: string },
    parentId: string | null,
    depth: number,
  ) {
    const siblings: DocmostSidebarPage[] = []
    let cursor: string | undefined
    for (;;) {
      const res = await client.listSidebarPages({ ...parent, cursor })
      siblings.push(...res.items)
      if (!res.meta?.hasNextPage || !res.meta.nextCursor) break
      cursor = res.meta.nextCursor
    }
    siblings.sort((a, b) => (a.position ?? "").localeCompare(b.position ?? ""))
    for (const item of siblings) {
      out.push({
        id: item.id,
        slugId: item.slugId,
        title: item.title,
        parentPageId: parentId,
        position: item.position,
        depth,
        hasChildren: item.hasChildren,
        canEdit: item.canEdit,
      })
      if (item.hasChildren) await level({ pageId: item.id }, item.id, depth + 1)
    }
  }

  await level({ spaceId }, null, 0)
  return out
}
