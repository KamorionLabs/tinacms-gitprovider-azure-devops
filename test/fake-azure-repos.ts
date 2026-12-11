// In-memory model of the three Azure Repos REST endpoints the provider uses (refs, items,
// pushes), served through a `fetch` function. Behaviour follows Azure DevOps Services:
// prefix-matching ref filter, 404 for missing items, 409 TF401028 for a stale oldObjectId.
import { createHash, randomBytes } from 'node:crypto'

export interface Commit {
  id: string
  parent?: string
  tree: Map<string, Buffer>
  comment: string
  author?: { name: string, email: string, date: string }
  changes: Array<{ changeType: string, path: string }>
}

export interface RecordedRequest {
  method: string
  url: URL
  headers: Record<string, string>
  body?: any
}

type Reply = { status: number, body?: unknown, headers?: Record<string, string> } | 'network-error'

export const blobId = (content: Buffer): string =>
  createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')

export class FakeAzureRepos {
  readonly commits = new Map<string, Commit>()
  readonly refs = new Map<string, string>()
  readonly requests: RecordedRequest[] = []
  /** Expected Authorization header; anything else gets the 203 sign-in page. */
  expectedAuth?: string
  /** Called before a push is applied; may move the branch to simulate another writer. */
  beforePush?: (fake: FakeAzureRepos) => void
  /** Replies served before normal handling, consumed in order, for matching requests. */
  readonly injected: Array<{ match: (r: RecordedRequest) => boolean, reply: Reply }> = []
  private pushId = 0

  constructor (readonly basePath: string, files: Record<string, string> = {}, branches = ['main']) {
    const tree = new Map(Object.entries(files).map(([p, c]) => [p, Buffer.from(c, 'utf8')]))
    const root: Commit = { id: this.newId(), tree, comment: 'initial', changes: [] }
    this.commits.set(root.id, root)
    for (const b of branches) this.refs.set(`refs/heads/${b}`, root.id)
  }

  private newId (): string {
    return randomBytes(20).toString('hex')
  }

  head (branch = 'main'): Commit {
    return this.commits.get(this.refs.get(`refs/heads/${branch}`) as string) as Commit
  }

  file (path: string, branch = 'main'): string | undefined {
    return this.head(branch).tree.get(path)?.toString('utf8')
  }

  pushes (): RecordedRequest[] {
    return this.requests.filter(r => r.method === 'POST' && r.url.pathname.endsWith('/pushes'))
  }

  /** Commit directly to a branch, as another client would. */
  foreignCommit (path: string, content: string, branch = 'main'): void {
    const parent = this.head(branch)
    const tree = new Map(parent.tree)
    tree.set(path, Buffer.from(content, 'utf8'))
    const commit: Commit = { id: this.newId(), parent: parent.id, tree, comment: 'foreign', changes: [{ changeType: 'edit', path }] }
    this.commits.set(commit.id, commit)
    this.refs.set(`refs/heads/${branch}`, commit.id)
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    const req: RecordedRequest = { method: init?.method ?? 'GET', url, headers, body }
    this.requests.push(req)

    const i = this.injected.findIndex(x => x.match(req))
    if (i >= 0) {
      const { reply } = this.injected.splice(i, 1)[0]
      if (reply === 'network-error') throw new TypeError('fetch failed')
      return json(reply.status, reply.body, reply.headers)
    }

    if (this.expectedAuth !== undefined && headers.authorization !== this.expectedAuth) {
      return new Response('<html><body>Sign in</body></html>', { status: 203, headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    if (url.searchParams.get('api-version') === null) return json(400, { message: 'api-version missing' })
    if (!url.pathname.startsWith(this.basePath)) return json(404, { message: `unknown repository ${url.pathname}` })

    const route = url.pathname.slice(this.basePath.length)
    if (req.method === 'GET' && route === '/refs') return this.getRefs(url)
    if (req.method === 'GET' && route === '/items') return url.searchParams.has('scopePath') ? this.listItems(url) : this.getItem(url)
    if (req.method === 'GET' && route.startsWith('/blobs/')) return this.getBlob(route.slice('/blobs/'.length))
    if (req.method === 'POST' && route === '/pushes') return this.push(body)
    return json(404, { message: `no route ${req.method} ${route}` })
  }

  private getRefs (url: URL): Response {
    const filter = `refs/${url.searchParams.get('filter') ?? ''}`
    const value = [...this.refs].filter(([name]) => name.startsWith(filter)).map(([name, objectId]) => ({ name, objectId }))
    return json(200, { value, count: value.length })
  }

  private getItem (url: URL): Response {
    const path = url.searchParams.get('path') as string
    const commit = this.commits.get(url.searchParams.get('versionDescriptor.version') as string)
    if (commit === undefined) return json(404, { typeKey: 'GitUnresolvableToCommitException', message: 'TF401175: commit not found' })
    const content = commit.tree.get(path)
    if (content !== undefined) return json(200, { objectId: blobId(content), gitObjectType: 'blob', path, commitId: commit.id })
    if ([...commit.tree.keys()].some(p => p.startsWith(path + '/'))) {
      return json(200, { objectId: 'f'.repeat(40), gitObjectType: 'tree', isFolder: true, path })
    }
    return json(404, { typeKey: 'GitItemNotFoundException', message: `TF401174: The item '${path}' could not be found` })
  }

  /** Recursive listing: the scope folder, its subfolders and its files, as Azure DevOps answers. */
  private listItems (url: URL): Response {
    const scope = (url.searchParams.get('scopePath') as string).replace(/\/+$/, '') || '/'
    const commit = this.commits.get(url.searchParams.get('versionDescriptor.version') as string)
    if (commit === undefined) return json(404, { typeKey: 'GitUnresolvableToCommitException', message: 'TF401175: commit not found' })
    const prefix = scope === '/' ? '/' : scope + '/'
    const files = [...commit.tree].filter(([p]) => p.startsWith(prefix))
    if (files.length === 0 && scope !== '/') {
      return json(404, { typeKey: 'GitItemNotFoundException', message: `TF401174: The item '${scope}' could not be found` })
    }
    const folders = new Set<string>([scope])
    for (const [p] of files) {
      const parts = p.split('/')
      for (let i = 2; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'))
    }
    const value = [
      ...[...folders].map(path => ({ objectId: 'f'.repeat(40), gitObjectType: 'tree', isFolder: true, path })),
      ...files.map(([path, content]) => ({ objectId: blobId(content), gitObjectType: 'blob', path }))
    ]
    return json(200, { count: value.length, value })
  }

  private getBlob (id: string): Response {
    for (const commit of this.commits.values()) {
      for (const content of commit.tree.values()) {
        if (blobId(content) === id) return new Response(new Uint8Array(content), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      }
    }
    return json(404, { typeKey: 'GitObjectNotFoundException', message: `TF401029: blob ${id} not found` })
  }

  private push (body: any): Response {
    this.beforePush?.(this)
    const [refUpdate] = body.refUpdates
    const current = this.refs.get(refUpdate.name)
    if (current === undefined) return json(404, { message: `TF401398: branch ${refUpdate.name} not found` })
    if (current !== refUpdate.oldObjectId) {
      return json(409, {
        typeKey: 'GitReferenceStaleException',
        message: `TF401028: The reference '${refUpdate.name}' has already been updated by another client, so you cannot update it. Please try again.`
      })
    }
    const parent = this.commits.get(current) as Commit
    const tree = new Map(parent.tree)
    const [c] = body.commits
    for (const change of c.changes) {
      const path = change.item.path
      const exists = tree.has(path)
      if (change.changeType === 'add' && exists) return json(400, { message: `TF402462: ${path} already exists` })
      if ((change.changeType === 'edit' || change.changeType === 'delete') && !exists) {
        return json(400, { message: `TF401174: ${path} could not be found` })
      }
      if (change.changeType === 'delete') tree.delete(path)
      else {
        if (change.newContent.contentType !== 'base64encoded') return json(400, { message: 'unexpected contentType' })
        tree.set(path, Buffer.from(change.newContent.content, 'base64'))
      }
    }
    const commit: Commit = {
      id: this.newId(),
      parent: current,
      tree,
      comment: c.comment,
      author: c.author,
      changes: c.changes.map((x: any) => ({ changeType: x.changeType, path: x.item.path }))
    }
    this.commits.set(commit.id, commit)
    this.refs.set(refUpdate.name, commit.id)
    return json(201, { pushId: ++this.pushId, commits: [{ commitId: commit.id }], refUpdates: [{ name: refUpdate.name, newObjectId: commit.id }] })
  }
}

function json (status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8; api-version=7.1', ActivityId: 'activity-123', ...headers }
  })
}
