import { readFile } from "node:fs/promises"
import path from "node:path"
import { Agent, fetch as undiciFetch, FormData as UndiciFormData } from "undici"

export interface DocmostPageMeta {
  limit: number
  hasNextPage: boolean
  hasPrevPage: boolean
  nextCursor: string | null
  prevCursor: string | null
}

export interface DocmostSpace {
  id: string
  name: string
  slug: string
  visibility?: string
  defaultRole?: string
  memberCount?: number
  isPersonal?: boolean
}

export interface DocmostSidebarPage {
  id: string
  title: string
  slugId?: string
  parentPageId: string | null
  hasChildren: boolean
  position: string
  canEdit?: boolean
  spaceId?: string
}

export interface DocmostPageInfo {
  id: string
  slugId?: string
  title: string
  content: string
  spaceId: string
  parentPageId: string | null
  isLocked?: boolean
  permissions?: unknown
  contributorIds?: string[]
  creatorId?: string
  lastUpdatedById?: string
  createdAt?: string
  updatedAt?: string
}

// Docmost wraps every response as { data, success, status }.
function unwrap<T>(body: unknown): T {
  if (body && typeof body === "object" && "data" in body) {
    return (body as { data: T }).data
  }
  return body as T
}

let cachedDispatcher: Agent | undefined

async function getDispatcher(): Promise<Agent | undefined> {
  const caPath = process.env.DOCMOST_CA_CERT_PATH
  if (!caPath) return undefined
  if (cachedDispatcher) return cachedDispatcher

  const ca = await readFile(path.resolve(caPath), "utf8")
  cachedDispatcher = new Agent({ connect: { ca } })
  return cachedDispatcher
}

export class DocmostClient {
  private baseUrl: string
  private authCookie: string | undefined

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "")
  }

  async login(email: string, password: string): Promise<void> {
    const res = await this.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    })
    if (!res.ok) {
      throw new Error(`Docmost login failed: ${res.status} ${await res.text()}`)
    }
    const cookies = res.headers.getSetCookie?.() ?? []
    if (cookies.length === 0) {
      throw new Error("Docmost login did not return a Set-Cookie header")
    }
    this.authCookie = cookies.map((c) => c.split(";")[0].trim()).join("; ")
  }

  async listSpaces(): Promise<{ items: DocmostSpace[]; meta: DocmostPageMeta }> {
    return this.postJson("/api/spaces/", { page: 1, limit: 100 })
  }

  // Read-only: workspace-level metadata (name, plan, trashRetentionDays, ...).
  // Docmost does not expose its software version here or in any JSON endpoint.
  async getWorkspaceInfo(): Promise<Record<string, unknown>> {
    return this.postJson("/api/workspace/info", {})
  }

  async getPageInfo(params: { pageId: string }): Promise<DocmostPageInfo> {
    return this.postJson("/api/pages/info", { pageId: params.pageId, format: "markdown" })
  }

  // Kept for existing callers; same endpoint, title-only shape.
  async getPageContent(params: { pageId: string }): Promise<{ content: unknown; title: string }> {
    return this.postJson("/api/pages/info", { pageId: params.pageId, format: "markdown" })
  }

  // ProseMirror JSON (no `format` param) - the full-fidelity source of truth,
  // used to archive content and to detect page links/mentions the Markdown
  // export drops.
  async getPageJson(params: { pageId: string }): Promise<DocmostPageInfo & { content: unknown }> {
    return this.postJson("/api/pages/info", { pageId: params.pageId })
  }

  // Historical version content. The working request param is `historyId`
  // (verified empirically; `id`/`pageHistoryId` return 400).
  async getPageHistoryInfo(params: { historyId: string }): Promise<Record<string, unknown>> {
    return this.postJson("/api/pages/history/info", { historyId: params.historyId })
  }

  // Docmost paginates via a `cursor` request param + `meta.nextCursor`/`hasNextPage`
  // response (verified empirically; `page`/`nextCursor` params do NOT advance).
  async listSidebarPages(params: { spaceId?: string; pageId?: string; cursor?: string }): Promise<{
    items: DocmostSidebarPage[]
    meta: DocmostPageMeta
  }> {
    return this.postJson("/api/pages/sidebar-pages", {
      spaceId: params.spaceId,
      pageId: params.pageId,
      cursor: params.cursor,
      limit: 100,
    })
  }

  async listPageHistory(params: { pageId: string; cursor?: string }): Promise<{
    items: Array<{ id: string }>
    meta: DocmostPageMeta
  }> {
    return this.postJson("/api/pages/history", {
      pageId: params.pageId,
      cursor: params.cursor,
      limit: 100,
    })
  }

  async listComments(params: { pageId: string; cursor?: string }): Promise<{
    items: Array<{ id: string }>
    meta: DocmostPageMeta
  }> {
    return this.postJson("/api/comments", {
      pageId: params.pageId,
      cursor: params.cursor,
      limit: 100,
    })
  }

  async deletePage(params: { pageId: string; permanentlyDelete?: boolean }): Promise<void> {
    await this.postJson("/api/pages/delete", {
      pageId: params.pageId,
      permanentlyDelete: params.permanentlyDelete ?? true,
    })
  }

  async restorePage(params: { pageId: string }): Promise<void> {
    await this.postJson("/api/pages/restore", { pageId: params.pageId })
  }

  async movePage(params: { pageId: string; parentPageId: string | null; position: string }): Promise<void> {
    await this.postJson("/api/pages/move", {
      pageId: params.pageId,
      parentPageId: params.parentPageId,
      position: params.position,
    })
  }

  async createPage(params: {
    spaceId: string
    parentPageId?: string
    title: string
  }): Promise<{ id: string }> {
    return this.postJson("/api/pages/create", {
      spaceId: params.spaceId,
      parentPageId: params.parentPageId,
      title: params.title,
    })
  }

  async updatePageContent(params: { pageId: string; markdown: string }): Promise<void> {
    await this.postJson("/api/pages/update", {
      pageId: params.pageId,
      content: params.markdown,
      format: "markdown",
      operation: "replace",
    })
  }

  async uploadFile(params: { pageId: string; filePath: string }): Promise<{ id: string; fileName: string }> {
    const fileBuffer = await readFile(params.filePath)
    return this.uploadFileBuffer({
      pageId: params.pageId,
      fileName: path.basename(params.filePath),
      fileBuffer,
    })
  }

  async uploadFileBuffer(params: {
    pageId: string
    fileName: string
    fileBuffer: Buffer
  }): Promise<{ id: string; fileName: string }> {
    const form = new UndiciFormData()
    form.append("pageId", params.pageId)
    form.append("file", new Blob([new Uint8Array(params.fileBuffer)]), params.fileName)

    const res = await this.request("/api/files/upload", {
      method: "POST",
      headers: this.authHeaders(),
      body: form,
    })
    if (!res.ok) {
      throw new Error(`Docmost file upload failed: ${res.status} ${await res.text()}`)
    }
    return unwrap<{ id: string; fileName: string }>(await res.json())
  }

  // Read-only HEAD to read an attachment's Content-Length without downloading
  // the body. Returns null if the server doesn't report a size or the file is
  // gone. pathName is the "/api/files/<id>/<name>" link found in page content.
  async headFileSize(pathName: string): Promise<number | null> {
    const res = await this.request(pathName, { method: "HEAD", headers: this.authHeaders() })
    if (!res.ok) return null
    const len = res.headers.get("content-length")
    return len ? Number(len) : null
  }

  // Read-only download of an attachment's bytes. pathName is the
  // "/api/files/<id>/<name>" link found in page content.
  async downloadFile(pathName: string): Promise<Buffer | null> {
    const res = await this.request(pathName, { method: "GET", headers: this.authHeaders() })
    if (!res.ok) return null
    return Buffer.from(await res.arrayBuffer())
  }

  private async postJson<T>(pathName: string, body: unknown): Promise<T> {
    const res = await this.request(pathName, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.authHeaders() },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      throw new Error(`Docmost ${pathName} failed: ${res.status} ${await res.text()}`)
    }
    return unwrap<T>(await res.json())
  }

  private async request(pathName: string, init: Parameters<typeof undiciFetch>[1]) {
    const dispatcher = await getDispatcher()
    return undiciFetch(`${this.baseUrl}${pathName}`, { ...init, dispatcher })
  }

  private authHeaders(): Record<string, string> {
    if (!this.authCookie) throw new Error("DocmostClient: call login() first")
    return { Cookie: this.authCookie }
  }
}
