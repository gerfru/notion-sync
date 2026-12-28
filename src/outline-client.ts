import { readFile } from "node:fs/promises"
import path from "node:path"
import { Agent, fetch as undiciFetch, FormData as UndiciFormData } from "undici"

// Outline wraps list responses as { data, pagination, policies, ok, status }.
export interface OutlinePagination {
  limit: number
  offset: number
  nextPath?: string
  total?: number
}

export interface OutlineListResult<T> {
  data: T[]
  pagination: OutlinePagination
}

export interface OutlineDocNode {
  id: string
  title: string
  url?: string
  children: OutlineDocNode[]
}

let cachedDispatcher: Agent | undefined

async function getDispatcher(): Promise<Agent | undefined> {
  const caPath = process.env.OUTLINE_CA_CERT_PATH
  if (!caPath) return undefined
  if (cachedDispatcher) return cachedDispatcher
  const ca = await readFile(path.resolve(caPath), "utf8")
  cachedDispatcher = new Agent({ connect: { ca } })
  return cachedDispatcher
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Outline API client. Read methods are always safe; write methods are only
// invoked by the migrator when run with --execute. Handles 429/5xx with
// backoff honoring Retry-After.
export class OutlineClient {
  private baseUrl: string
  private apiKey: string
  private maxRetries = 4

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "")
    this.apiKey = apiKey
  }

  // Returns the raw { ok, status, message } so callers can distinguish a 403
  // (scope denied) from a real failure without throwing. Used for scope probes.
  async probe(method: string, body: unknown): Promise<{ status: number; ok: boolean; message?: string }> {
    const res = await this.request(`/api/${method}`, body)
    let parsed: { ok?: boolean; message?: string } = {}
    try {
      parsed = (await res.json()) as { ok?: boolean; message?: string }
    } catch {
      /* non-JSON body */
    }
    return { status: res.status, ok: parsed.ok ?? res.ok, message: parsed.message }
  }

  // --- reads ---

  async listCollections(): Promise<OutlineListResult<{ id: string; name: string }>> {
    return this.pageAll("/api/collections.list", {})
  }

  async listDocuments(collectionId?: string): Promise<OutlineListResult<{ id: string; title: string }>> {
    return this.pageAll("/api/documents.list", collectionId ? { collectionId } : {})
  }

  // Nested document structure of a collection (for hierarchy/order validation).
  async collectionStructure(collectionId: string): Promise<OutlineDocNode[]> {
    return this.postJson("/api/collections.documents", { id: collectionId })
  }

  async collectionInfo(id: string): Promise<{ permission: string | null; sharing: boolean | null }> {
    return this.postJson("/api/collections.info", { id })
  }

  async getDocument(id: string): Promise<{
    id: string
    title: string
    text: string
    parentDocumentId: string | null
    collectionId: string
  }> {
    return this.postJson("/api/documents.info", { id })
  }

  // --- writes (only used with --execute) ---

  // Private collection: permission null = no default member access; sharing
  // false = no public share links (avoids any unintended access widening).
  async createCollection(params: {
    name: string
    description?: string
  }): Promise<{ id: string; name: string }> {
    return this.postJson("/api/collections.create", {
      name: params.name,
      description: params.description ?? "",
      permission: null,
      sharing: false,
    })
  }

  async createDocument(params: {
    title: string
    text: string
    collectionId: string
    parentDocumentId?: string
    publish?: boolean
  }): Promise<{ id: string; url: string }> {
    return this.postJson("/api/documents.create", {
      title: params.title,
      text: params.text,
      collectionId: params.collectionId,
      parentDocumentId: params.parentDocumentId,
      publish: params.publish ?? true,
    })
  }

  async updateDocument(params: { id: string; text: string; title?: string }): Promise<{ id: string }> {
    return this.postJson("/api/documents.update", {
      id: params.id,
      text: params.text,
      title: params.title,
    })
  }

  // Two-step Outline upload: attachments.create reserves the record and returns
  // a signed form; the actual bytes go to uploadUrl WITHOUT the bearer token
  // (the form's `sig` authorizes it - sending the API key there is rejected by
  // the files.create scope). Returns the markdown-referencable attachment url.
  async uploadAttachment(params: {
    documentId: string
    fileName: string
    contentType: string
    buffer: Buffer
  }): Promise<{ id: string; url: string }> {
    const created = await this.postJson<{
      uploadUrl: string
      form: Record<string, string>
      attachment: { id: string; url: string }
    }>("/api/attachments.create", {
      name: params.fileName,
      contentType: params.contentType,
      size: params.buffer.length,
      documentId: params.documentId,
    })

    const form = new UndiciFormData()
    for (const [k, v] of Object.entries(created.form)) form.append(k, v)
    form.append(
      "file",
      new Blob([new Uint8Array(params.buffer)], { type: params.contentType }),
      params.fileName,
    )

    const dispatcher = await getDispatcher()
    const res = await this.withRetry(() =>
      undiciFetch(`${this.baseUrl}${created.uploadUrl}`, { method: "POST", body: form, dispatcher }),
    )
    if (!res.ok) {
      throw new Error(`Outline upload failed: ${res.status} ${await res.text()}`)
    }
    return created.attachment
  }

  // --- internals ---

  private async pageAll<T>(pathName: string, extra: Record<string, unknown>): Promise<OutlineListResult<T>> {
    const all: T[] = []
    let offset = 0
    let lastPagination: OutlinePagination = { limit: 100, offset: 0 }
    for (;;) {
      const res = await this.request(pathName, { ...extra, limit: 100, offset })
      if (!res.ok) throw new Error(`Outline ${pathName} failed: ${res.status} ${await res.text()}`)
      const body = (await res.json()) as { data: T[]; pagination: OutlinePagination }
      all.push(...body.data)
      lastPagination = body.pagination
      if (body.data.length < 100) break
      offset += 100
    }
    return {
      data: all,
      pagination: { ...lastPagination, offset: 0, total: lastPagination.total ?? all.length },
    }
  }

  private async postJson<T>(pathName: string, body: unknown): Promise<T> {
    const res = await this.request(pathName, body)
    if (!res.ok) throw new Error(`Outline ${pathName} failed: ${res.status} ${await res.text()}`)
    const parsed = (await res.json()) as { data?: T }
    return (parsed.data ?? parsed) as T
  }

  private async request(pathName: string, body: unknown) {
    const dispatcher = await getDispatcher()
    return this.withRetry(() =>
      undiciFetch(`${this.baseUrl}${pathName}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        dispatcher,
      }),
    )
  }

  // Retries transient failures (429, 5xx) with exponential backoff, honoring a
  // Retry-After header when present. 4xx (except 429) are returned as-is.
  private async withRetry(fn: () => ReturnType<typeof undiciFetch>): ReturnType<typeof undiciFetch> {
    let lastErr: unknown
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await fn()
        if (res.status !== 429 && res.status < 500) return res
        if (attempt === this.maxRetries) return res
        const retryAfter = Number(res.headers.get("retry-after"))
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2 ** attempt * 500
        await sleep(waitMs)
      } catch (err) {
        lastErr = err
        if (attempt === this.maxRetries) throw err
        await sleep(2 ** attempt * 500)
      }
    }
    throw lastErr
  }
}
