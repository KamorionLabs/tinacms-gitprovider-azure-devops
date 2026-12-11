import { createHash } from 'node:crypto'
import { getCommitContext, type CommitAuthor, type CommitContext } from './context.js'
import { AzureDevOpsError, ConflictError, FileNotFoundError } from './errors.js'

export { withCommitContext, getCommitContext, type CommitAuthor, type CommitContext } from './context.js'
export { AzureDevOpsError, ConflictError, FileNotFoundError, type AzureDevOpsErrorDetails } from './errors.js'

/** OAuth scope of the Azure DevOps resource, for Microsoft Entra token requests. */
export const ADO_SCOPE = '499b84ac-1321-427f-aa17-267ca6975798/.default'

/** Same shape as `GitProvider` in `@tinacms/datalayer`, declared here to avoid depending on it. */
export interface GitProvider {
  onPut: (key: string, value: string) => Promise<void>
  onDelete: (key: string) => Promise<void>
}

export type AzureDevOpsAuth =
  | { type: 'bearer', getToken: () => string | Promise<string> }
  | { type: 'pat', token: string }

export type CommitOperation = 'create' | 'update' | 'delete'

export interface CommitMessageInfo {
  op: CommitOperation
  /** Repository path, with a leading slash. */
  path: string
  /** Key as TinaCMS passed it. */
  key: string
}

export interface Logger {
  debug?: (message: string, data?: Record<string, unknown>) => void
  info?: (message: string, data?: Record<string, unknown>) => void
  warn?: (message: string, data?: Record<string, unknown>) => void
  error?: (message: string, data?: Record<string, unknown>) => void
}

export interface AzureDevOpsProviderOptions {
  /** Azure DevOps Services organization (`https://dev.azure.com/{organization}`). */
  organization?: string
  /** Collection URL, for Azure DevOps Server, e.g. `https://ado.example.com/tfs/DefaultCollection`. */
  organizationUrl?: string
  project: string
  /** Repository name or id. */
  repository: string
  /** Short branch name; `refs/heads/` is added. The branch must exist. */
  branch: string
  /** Prefix inside the repository under which TinaCMS keys are written. */
  rootPath?: string
  auth: AzureDevOpsAuth
  /** Commit message, or a function building it. Default: `Update content/x.md (TinaCMS)`. */
  commitMessage?: string | ((info: CommitMessageInfo) => string)
  /** Resolves the author when no `withCommitContext` is active. */
  commitInfo?: (info: CommitMessageInfo) => CommitContext | undefined | Promise<CommitContext | undefined>
  /** Default `7.1`. */
  apiVersion?: string
  /** Pushes retried after a concurrent update of the branch. Default 5. */
  maxConflictRetries?: number
  /** Attempts per HTTP request on throttling, 5xx and network errors. Default 4. */
  maxRequestAttempts?: number
  /** Default 15000. */
  requestTimeoutMs?: number
  /** Upper bound on a `Retry-After` wait. Default 30000. */
  maxRetryAfterMs?: number
  fetch?: typeof globalThis.fetch
  logger?: Logger
}

interface Response<T> { status: number, data: T }

interface GitRef { name: string, objectId: string }
interface GitItem { objectId: string, gitObjectType?: string, isFolder?: boolean }

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function jitter (attempt: number, base = 100, cap = 5000): number {
  const max = Math.min(cap, base * 2 ** attempt)
  return max / 2 + Math.random() * max / 2
}

/** Git blob id of UTF-8 text, as `git hash-object` computes it. */
export function gitBlobId (content: string | Uint8Array): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/**
 * Normalizes a repository-relative path: forward slashes, no empty or `.` segments.
 * Rejects `..` so a key can never escape `rootPath`.
 */
export function normalizePath (path: string, what = 'path'): string[] {
  const segments = path.replace(/\\/g, '/').split('/').filter(s => s !== '' && s !== '.')
  if (segments.includes('..')) throw new TypeError(`The ${what} must not contain '..': ${path}`)
  return segments
}

export class AzureDevOpsProvider implements GitProvider {
  readonly project: string
  readonly repository: string
  readonly branch: string
  readonly rootPath?: string

  private readonly baseUrl: string
  private readonly auth: AzureDevOpsAuth
  private readonly root: string[]
  private readonly commitMessage?: AzureDevOpsProviderOptions['commitMessage']
  private readonly commitInfo?: AzureDevOpsProviderOptions['commitInfo']
  private readonly apiVersion: string
  private readonly maxConflictRetries: number
  private readonly maxRequestAttempts: number
  private readonly requestTimeoutMs: number
  private readonly maxRetryAfterMs: number
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly logger: Logger
  /** Serializes operations of this instance, so it never races against itself. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor (options: AzureDevOpsProviderOptions) {
    if (options == null || typeof options !== 'object') throw new TypeError('options must be an object')
    const { organization, organizationUrl, project, repository, branch, auth } = options

    if ((organization === undefined) === (organizationUrl === undefined)) {
      throw new TypeError("Give exactly one of 'organization' (Azure DevOps Services) or 'organizationUrl' (Azure DevOps Server)")
    }
    for (const [name, value] of Object.entries({ project, repository, branch })) {
      if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`The option '${name}' must be a non-empty string`)
    }
    if (branch.startsWith('refs/')) throw new TypeError(`The option 'branch' is a short name, without 'refs/heads/': ${branch}`)
    if (auth?.type === 'bearer') {
      if (typeof auth.getToken !== 'function') throw new TypeError("auth.getToken must be a function")
    } else if (auth?.type === 'pat') {
      if (typeof auth.token !== 'string' || auth.token === '') throw new TypeError('auth.token must be a non-empty string')
    } else {
      throw new TypeError("The option 'auth' must be { type: 'bearer', getToken } or { type: 'pat', token }")
    }

    const collection = organizationUrl !== undefined
      ? organizationUrl.replace(/\/+$/, '')
      : `https://dev.azure.com/${encodeURIComponent(organization as string)}`
    if (!/^https?:\/\//.test(collection)) throw new TypeError(`Invalid organizationUrl: ${organizationUrl}`)

    this.project = project
    this.repository = repository
    this.branch = branch
    this.root = normalizePath(options.rootPath ?? '', 'rootPath')
    this.rootPath = this.root.length > 0 ? this.root.join('/') : undefined
    this.baseUrl = `${collection}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repository)}`
    this.auth = auth
    this.commitMessage = options.commitMessage
    this.commitInfo = options.commitInfo
    this.apiVersion = options.apiVersion ?? '7.1'
    this.maxConflictRetries = options.maxConflictRetries ?? 5
    this.maxRequestAttempts = Math.max(1, options.maxRequestAttempts ?? 4)
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15000
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 30000
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.logger = options.logger ?? {}
    if (typeof this.fetchImpl !== 'function') throw new TypeError('No fetch implementation available')
  }

  /** Repository path for a TinaCMS key, with a leading slash. */
  pathFor (key: string): string {
    const segments = normalizePath(key, 'key')
    if (segments.length === 0) throw new TypeError(`Invalid key: '${key}'`)
    return '/' + [...this.root, ...segments].join('/')
  }

  async onPut (key: string, value: string): Promise<void> {
    if (typeof value !== 'string') throw new TypeError('value must be a string')
    const path = this.pathFor(key)
    await this.serialize(() => this.commit(key, path, value))
  }

  async onDelete (key: string): Promise<void> {
    const path = this.pathFor(key)
    await this.serialize(() => this.commit(key, path, undefined))
  }

  private serialize<T> (fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** One commit changing `path` to `value` (or deleting it when `value` is undefined). */
  private async commit (key: string, path: string, value: string | undefined): Promise<void> {
    const context = getCommitContext()
    const newBlob = value === undefined ? undefined : gitBlobId(value)
    const content = value === undefined ? undefined : Buffer.from(value, 'utf8').toString('base64')
    let lastConflict: AzureDevOpsError | undefined

    for (let attempt = 0; attempt <= this.maxConflictRetries; attempt++) {
      if (attempt > 0) await sleep(jitter(attempt))
      const token = await this.token()
      const headId = await this.head(token)
      const existing = await this.item(path, headId, token)

      if (value === undefined && existing === undefined) {
        throw new FileNotFoundError(path, `${this.project}/${this.repository}@${this.branch}`)
      }
      if (newBlob !== undefined && existing === newBlob) {
        this.logger.debug?.('unchanged, no commit', { path })
        return
      }

      const op: CommitOperation = value === undefined ? 'delete' : existing === undefined ? 'create' : 'update'
      const info: CommitMessageInfo = { op, path, key }
      const ctx = context ?? await this.commitInfo?.(info)
      const change: Record<string, unknown> = { changeType: op === 'create' ? 'add' : op === 'update' ? 'edit' : 'delete', item: { path } }
      if (content !== undefined) change.newContent = { content, contentType: 'base64encoded' }
      const commit: Record<string, unknown> = { comment: this.message(info, ctx), changes: [change] }
      if (ctx?.author !== undefined) commit.author = authorOf(ctx.author)

      try {
        const res = await this.request<any>('POST', 'pushes', `${this.baseUrl}/pushes`, token, {
          refUpdates: [{ name: `refs/heads/${this.branch}`, oldObjectId: headId }],
          commits: [commit]
        })
        this.logger.info?.('pushed', {
          path, op, pushId: res.data?.pushId, commitId: res.data?.commits?.[0]?.commitId, attempt
        })
        return
      } catch (err) {
        if (err instanceof AzureDevOpsError && isStale(err)) {
          lastConflict = err
          this.logger.warn?.('branch moved, retrying', { path, attempt, headId })
          continue
        }
        throw err
      }
    }

    throw new ConflictError(
      `Could not push ${path} to ${this.branch}: the branch kept moving (${this.maxConflictRetries + 1} attempts)`,
      { status: 409, operation: 'POST pushes', typeKey: lastConflict?.typeKey, activityId: lastConflict?.activityId, cause: lastConflict }
    )
  }

  private message (info: CommitMessageInfo, ctx: CommitContext | undefined): string {
    const base = typeof this.commitMessage === 'function'
      ? this.commitMessage(info)
      : this.commitMessage ?? `${info.op === 'delete' ? 'Delete' : info.op === 'create' ? 'Create' : 'Update'} ${info.path.slice(1)} (TinaCMS)`
    const trailers = Object.entries(ctx?.trailers ?? {})
      .filter(([k, v]) => /^[A-Za-z0-9-]+$/.test(k) && typeof v === 'string' && !/[\r\n]/.test(v))
      .map(([k, v]) => `${k}: ${v}`)
    return trailers.length > 0 ? `${base}\n\n${trailers.join('\n')}` : base
  }

  private async token (): Promise<string> {
    if (this.auth.type === 'pat') return this.auth.token
    const token = await this.auth.getToken()
    if (typeof token !== 'string' || token === '') throw new TypeError('auth.getToken() returned no token')
    return token
  }

  private async head (token: string): Promise<string> {
    const name = `refs/heads/${this.branch}`
    const url = `${this.baseUrl}/refs?filter=${encodeURIComponent(`heads/${this.branch}`)}`
    const res = await this.request<{ value?: GitRef[] }>('GET', 'refs', url, token)
    // The filter is a prefix match: pick the exact ref.
    const ref = res.data.value?.find(r => r.name === name)
    if (ref === undefined) {
      throw new AzureDevOpsError(
        `Branch ${this.branch} does not exist in ${this.project}/${this.repository}`,
        { status: 404, operation: 'GET refs' }
      )
    }
    return ref.objectId
  }

  /** Blob id of `path` at `commitId`, or undefined when absent. */
  private async item (path: string, commitId: string, token: string): Promise<string | undefined> {
    const query = new URLSearchParams({
      path,
      'versionDescriptor.versionType': 'commit',
      'versionDescriptor.version': commitId,
      includeContent: 'false',
      $format: 'json'
    })
    const res = await this.request<GitItem>('GET', 'items', `${this.baseUrl}/items?${query.toString()}`, token, undefined, true)
    if (res.status === 404) return undefined
    if (res.data.isFolder === true || (res.data.gitObjectType !== undefined && res.data.gitObjectType !== 'blob')) {
      throw new AzureDevOpsError(`${path} is a folder, not a file`, { status: 409, operation: 'GET items' })
    }
    return res.data.objectId
  }

  private async request<T> (
    method: 'GET' | 'POST', operation: string, url: string, token: string, body?: unknown, allow404 = false
  ): Promise<Response<T>> {
    const op = `${method} ${operation}`
    const fullUrl = `${url}${url.includes('?') ? '&' : '?'}api-version=${encodeURIComponent(this.apiVersion)}`
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: this.auth.type === 'pat'
        ? `Basic ${Buffer.from(`:${token}`).toString('base64')}`
        : `Bearer ${token}`
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'

    for (let attempt = 1; ; attempt++) {
      let res: globalThis.Response
      try {
        this.logger.debug?.('request', { op, attempt })
        res = await this.fetchImpl(fullUrl, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.requestTimeoutMs)
        })
      } catch (err) {
        if (attempt < this.maxRequestAttempts) { await sleep(jitter(attempt, 200)); continue }
        throw new AzureDevOpsError(`${op} failed: ${(err as Error)?.name ?? 'Error'}: ${(err as Error)?.message ?? err}`, {
          status: 0, operation: op, cause: err
        })
      }

      const activityId = res.headers.get('ActivityId') ?? res.headers.get('X-TFS-Session') ?? undefined
      const type = res.headers.get('content-type') ?? ''

      // An invalid or expired credential gets a 203 with an HTML sign-in page, not a 401.
      if (res.status === 203 || (res.ok && type.includes('text/html'))) {
        await res.body?.cancel()
        throw new AzureDevOpsError(`${op}: authentication failed (Azure DevOps answered with a sign-in page)`, {
          status: 401, operation: op, activityId
        })
      }

      if (res.ok) {
        const data = (type.includes('json') ? await res.json() : undefined) as T
        return { status: res.status, data }
      }
      if (res.status === 404 && allow404) {
        await res.body?.cancel()
        return { status: 404, data: undefined as T }
      }

      const retryable = res.status === 429 || res.status >= 500
      if (retryable && attempt < this.maxRequestAttempts) {
        const retryAfter = Number(res.headers.get('Retry-After'))
        const wait = (res.status === 429 || res.status === 503) && Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, this.maxRetryAfterMs)
          : jitter(attempt, 200)
        await res.body?.cancel()
        this.logger.warn?.('retrying', { op, status: res.status, wait: Math.round(wait), activityId })
        await sleep(wait)
        continue
      }

      let message = res.statusText
      let typeKey: string | undefined
      try {
        const text = await res.text()
        const json = JSON.parse(text) as { message?: string, typeKey?: string }
        message = json.message ?? message
        typeKey = json.typeKey
      } catch { /* not JSON */ }
      if (/TF402455/.test(message)) {
        message += ' (branch policies reject direct pushes: use a branch without policies, or grant "Bypass policies when pushing")'
      }
      throw new AzureDevOpsError(`${op} failed with HTTP ${res.status}: ${message}`, {
        status: res.status, operation: op, typeKey, activityId
      })
    }
  }
}

function isStale (err: AzureDevOpsError): boolean {
  return err.operation === 'POST pushes' &&
    (err.status === 409 || err.typeKey === 'GitReferenceStaleException' || /TF401028/.test(err.message))
}

function authorOf (author: CommitAuthor): Record<string, string> {
  return { name: author.name, email: author.email, date: new Date().toISOString() }
}

export default AzureDevOpsProvider
