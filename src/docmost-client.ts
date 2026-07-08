import { readFile } from "node:fs/promises"
import path from "node:path"
import { Agent, fetch as undiciFetch, FormData as UndiciFormData } from "undici"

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

  async listSpaces(): Promise<{ items: Array<{ id: string; name: string; slug: string }> }> {
    return this.postJson("/api/spaces/", { page: 1, limit: 100 })
  }

  async getPageContent(params: { pageId: string }): Promise<{ content: unknown; title: string }> {
    return this.postJson("/api/pages/info", { pageId: params.pageId, format: "markdown" })
  }

  async listSidebarPages(params: { spaceId?: string; pageId?: string }): Promise<{
    items: Array<{ id: string; title: string; hasChildren: boolean; position: string }>
  }> {
    return this.postJson("/api/pages/sidebar-pages", {
      spaceId: params.spaceId,
      pageId: params.pageId,
      page: 1,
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
