import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  AzureDevOpsProvider, AzureDevOpsError, ConflictError, FileNotFoundError,
  withCommitContext, gitBlobId, normalizePath, type AzureDevOpsProviderOptions
} from '../src/index.js'
import { FakeAzureRepos } from './fake-azure-repos.js'

const BASE = '/acme/Web%20Sites/_apis/git/repositories/site-content'
const PAT = 'secret-pat-value'

function setup (files: Record<string, string> = {}, options: Partial<AzureDevOpsProviderOptions> = {}, branches?: string[]) {
  const fake = new FakeAzureRepos(BASE, files, branches)
  fake.expectedAuth = `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`
  const provider = new AzureDevOpsProvider({
    organization: 'acme',
    project: 'Web Sites',
    repository: 'site-content',
    branch: 'main',
    auth: { type: 'pat', token: PAT },
    fetch: fake.fetch,
    maxRetryAfterMs: 20,
    ...options
  })
  return { fake, provider }
}

describe('commits', () => {
  it('creates a file with an add change', async () => {
    const { fake, provider } = setup()
    await provider.onPut('content/posts/hello.md', '# Hello\n')
    assert.equal(fake.file('/content/posts/hello.md'), '# Hello\n')
    const head = fake.head()
    assert.deepEqual(head.changes, [{ changeType: 'add', path: '/content/posts/hello.md' }])
    assert.equal(head.comment, 'Create content/posts/hello.md (TinaCMS)')
    assert.equal(head.author, undefined, 'no author without context: Azure DevOps uses the pusher')
  })

  it('edits an existing file', async () => {
    const { fake, provider } = setup({ '/content/a.md': 'old' })
    await provider.onPut('content/a.md', 'new')
    assert.equal(fake.file('/content/a.md'), 'new')
    assert.deepEqual(fake.head().changes, [{ changeType: 'edit', path: '/content/a.md' }])
    assert.equal(fake.head().comment, 'Update content/a.md (TinaCMS)')
  })

  it('does not commit an unchanged file', async () => {
    const { fake, provider } = setup({ '/content/a.md': 'same\r\nbytes é' })
    const before = fake.head().id
    await provider.onPut('content/a.md', 'same\r\nbytes é')
    assert.equal(fake.head().id, before)
    assert.equal(fake.pushes().length, 0)
  })

  it('deletes a file', async () => {
    const { fake, provider } = setup({ '/content/a.md': 'x', '/content/b.md': 'y' })
    await provider.onDelete('content/a.md')
    assert.equal(fake.file('/content/a.md'), undefined)
    assert.equal(fake.file('/content/b.md'), 'y')
    assert.deepEqual(fake.head().changes, [{ changeType: 'delete', path: '/content/a.md' }])
    assert.equal(fake.head().comment, 'Delete content/a.md (TinaCMS)')
    assert.equal(fake.pushes()[0].body.commits[0].changes[0].newContent, undefined)
  })

  it('throws FileNotFoundError when deleting a missing file', async () => {
    const { fake, provider } = setup()
    await assert.rejects(provider.onDelete('content/missing.md'), FileNotFoundError)
    assert.equal(fake.pushes().length, 0)
  })

  it('keeps bytes intact: non-ASCII, CRLF, emoji, empty file', async () => {
    const { fake, provider } = setup()
    const text = '---\r\ntitle: Été à Paris 😀\r\n---\r\n\r\nCorps du texte\n'
    await provider.onPut('a.md', text)
    await provider.onPut('empty.md', '')
    assert.equal(fake.file('/a.md'), text)
    assert.equal(fake.file('/empty.md'), '')
  })

  it('accepts a string or a function as commit message', async () => {
    const s = setup({}, { commitMessage: 'Edited with TinaCMS' })
    await s.provider.onPut('a.md', 'x')
    assert.equal(s.fake.head().comment, 'Edited with TinaCMS')
    const f = setup({}, { commitMessage: ({ op, key }) => `cms(${op}): ${key}` })
    await f.provider.onPut('a.md', 'x')
    assert.equal(f.fake.head().comment, 'cms(create): a.md')
  })
})

describe('concurrency', () => {
  it('retries when another client moved the branch', async () => {
    const { fake, provider } = setup({ '/content/a.md': 'v1' })
    let once = false
    fake.beforePush = f => { if (!once) { once = true; f.foreignCommit('/content/other.md', 'theirs') } }
    await provider.onPut('content/a.md', 'v2')
    assert.equal(fake.file('/content/a.md'), 'v2')
    assert.equal(fake.file('/content/other.md'), 'theirs', 'the other commit is kept')
    assert.equal(fake.pushes().length, 2)
    assert.deepEqual(fake.head().changes, [{ changeType: 'edit', path: '/content/a.md' }])
  })

  it('becomes a no-op when the concurrent commit wrote the same content', async () => {
    const { fake, provider } = setup({ '/a.md': 'v1' })
    let once = false
    fake.beforePush = f => { if (!once) { once = true; f.foreignCommit('/a.md', 'v2') } }
    await provider.onPut('a.md', 'v2')
    assert.equal(fake.pushes().length, 1, 'second attempt sees the same blob and stops')
    assert.equal(fake.head().comment, 'foreign')
  })

  it('gives up with ConflictError after maxConflictRetries', async () => {
    const { fake, provider } = setup({}, { maxConflictRetries: 2 })
    fake.beforePush = f => f.foreignCommit('/busy.md', String(Math.random()))
    await assert.rejects(provider.onPut('a.md', 'x'), (err: unknown) => {
      assert.ok(err instanceof ConflictError)
      assert.equal((err as ConflictError).status, 409)
      assert.equal((err as ConflictError).typeKey, 'GitReferenceStaleException')
      return true
    })
    assert.equal(fake.pushes().length, 3)
  })

  it('lands concurrent saves from several instances', async () => {
    const fake = new FakeAzureRepos(BASE)
    const make = () => new AzureDevOpsProvider({
      organization: 'acme', project: 'Web Sites', repository: 'site-content', branch: 'main',
      auth: { type: 'pat', token: PAT }, fetch: fake.fetch, maxConflictRetries: 20
    })
    const providers = [make(), make(), make()]
    await Promise.all(Array.from({ length: 9 }, (_, i) => providers[i % 3].onPut(`content/${i}.md`, `file ${i}`)))
    for (let i = 0; i < 9; i++) assert.equal(fake.file(`/content/${i}.md`), `file ${i}`)
  })

  it('serializes the operations of one instance', async () => {
    const { fake, provider } = setup()
    await Promise.all(Array.from({ length: 5 }, (_, i) => provider.onPut(`f${i}.md`, String(i))))
    assert.equal(fake.pushes().length, 5, 'no conflict, no retry')
    for (let i = 0; i < 5; i++) assert.equal(fake.file(`/f${i}.md`), String(i))
  })
})

describe('attribution', () => {
  it('sets the editor as author and appends trailers', async () => {
    const { fake, provider } = setup()
    await withCommitContext(
      { author: { name: 'Ada Editor', email: 'ada@example.com' }, trailers: { 'Edited-by': 'ada@example.com' } },
      () => provider.onPut('a.md', 'x')
    )
    const head = fake.head()
    assert.equal(head.author?.name, 'Ada Editor')
    assert.equal(head.author?.email, 'ada@example.com')
    assert.ok(!Number.isNaN(Date.parse(head.author?.date as string)))
    assert.equal(head.comment, 'Create a.md (TinaCMS)\n\nEdited-by: ada@example.com')
  })

  it('keeps contexts apart across concurrent requests', async () => {
    const { fake, provider } = setup()
    await Promise.all(['ada', 'bob', 'eve'].map(user => withCommitContext(
      { author: { name: user, email: `${user}@example.com` } },
      async () => {
        await new Promise(resolve => setTimeout(resolve, Math.random() * 10))
        await provider.onPut(`${user}.md`, user)
      }
    )))
    for (const c of fake.commits.values()) {
      if (c.changes.length === 0) continue
      assert.equal(c.changes[0].path, `/${c.author?.name}.md`)
    }
  })

  it('falls back to commitInfo, and drops unsafe trailers', async () => {
    const { fake, provider } = setup({}, {
      commitInfo: ({ path }) => ({ author: { name: 'Resolver', email: 'r@example.com' }, trailers: { 'X-Path': path, 'Bad Key': 'x', Injected: 'a\nSigned-off-by: someone' } })
    })
    await provider.onPut('a.md', 'x')
    assert.equal(fake.head().author?.name, 'Resolver')
    assert.equal(fake.head().comment, 'Create a.md (TinaCMS)\n\nX-Path: /a.md')
  })
})

describe('HTTP behaviour', () => {
  it('uses api-version, encoded project, Basic for a PAT', async () => {
    const { fake, provider } = setup()
    await provider.onPut('a.md', 'x')
    for (const r of fake.requests) {
      assert.equal(r.url.searchParams.get('api-version'), '7.1')
      assert.equal(r.url.origin, 'https://dev.azure.com')
      assert.ok(r.url.pathname.startsWith(BASE))
      assert.equal(r.headers.authorization, `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`)
    }
  })

  it('uses a bearer token from getToken and Azure DevOps Server URLs', async () => {
    const fake = new FakeAzureRepos('/tfs/DefaultCollection/Web%20Sites/_apis/git/repositories/site-content')
    fake.expectedAuth = 'Bearer entra-token'
    let calls = 0
    const provider = new AzureDevOpsProvider({
      organizationUrl: 'https://ado.example.com/tfs/DefaultCollection/',
      project: 'Web Sites', repository: 'site-content', branch: 'main',
      auth: { type: 'bearer', getToken: async () => { calls++; return 'entra-token' } },
      fetch: fake.fetch
    })
    await provider.onPut('a.md', 'x')
    assert.equal(fake.file('/a.md'), 'x')
    assert.equal(fake.requests[0].url.origin, 'https://ado.example.com')
    assert.equal(calls, 1, 'one token per operation attempt')
  })

  it('picks the exact branch, not a prefix match', async () => {
    const { fake, provider } = setup({}, {}, ['main-old', 'main'])
    const oldHead = fake.head('main-old').id
    await provider.onPut('a.md', 'x')
    assert.equal(fake.file('/a.md', 'main'), 'x')
    assert.equal(fake.head('main-old').id, oldHead)
  })

  it('fails clearly on a missing branch', async () => {
    const { provider } = setup({}, { branch: 'staging' })
    await assert.rejects(provider.onPut('a.md', 'x'), /Branch staging does not exist/)
  })

  it('honours Retry-After on 429 and 503', async () => {
    const { fake, provider } = setup()
    fake.injected.push(
      { match: r => r.url.pathname.endsWith('/refs'), reply: { status: 429, body: { message: 'throttled' }, headers: { 'Retry-After': '1' } } },
      { match: r => r.url.pathname.endsWith('/pushes'), reply: { status: 503, body: { message: 'unavailable' }, headers: { 'Retry-After': '1' } } }
    )
    await provider.onPut('a.md', 'x')
    assert.equal(fake.file('/a.md'), 'x')
  })

  it('retries 5xx and network errors, then gives up', async () => {
    const { fake, provider } = setup({}, { maxRequestAttempts: 3 })
    fake.injected.push(
      { match: r => r.url.pathname.endsWith('/items'), reply: { status: 500, body: { message: 'boom' } } },
      { match: r => r.url.pathname.endsWith('/items'), reply: 'network-error' }
    )
    await provider.onPut('a.md', 'x')
    assert.equal(fake.file('/a.md'), 'x')

    for (let i = 0; i < 3; i++) fake.injected.push({ match: r => r.url.pathname.endsWith('/refs'), reply: { status: 502 } })
    await assert.rejects(provider.onPut('b.md', 'y'), (err: unknown) => err instanceof AzureDevOpsError && err.status === 502)
  })

  it('does not retry 401/403 and never leaks the token', async () => {
    const { fake, provider } = setup()
    fake.injected.push({ match: () => true, reply: { status: 401, body: { message: 'TF400813: not authorized' } } })
    await assert.rejects(provider.onPut('a.md', 'x'), (err: unknown) => {
      assert.ok(err instanceof AzureDevOpsError)
      assert.equal(err.status, 401)
      assert.equal(err.activityId, 'activity-123')
      assert.ok(!JSON.stringify({ m: err.message, s: err.stack }).includes(PAT))
      return true
    })
    assert.equal(fake.requests.length, 1)
  })

  it('reports the 203 sign-in page as an authentication failure', async () => {
    const { fake } = setup()
    const provider = new AzureDevOpsProvider({
      organization: 'acme', project: 'Web Sites', repository: 'site-content', branch: 'main',
      auth: { type: 'pat', token: 'wrong' }, fetch: fake.fetch
    })
    await assert.rejects(provider.onPut('a.md', 'x'), /authentication failed/)
  })

  it('explains branch policy rejections', async () => {
    const { fake, provider } = setup()
    fake.injected.push({ match: r => r.url.pathname.endsWith('/pushes'), reply: { status: 403, body: { message: "TF402455: Pushes to this branch are not permitted; you must use a pull request to update this branch.", typeKey: 'GitRefUpdateRejectedByPolicyException' } } })
    await assert.rejects(provider.onPut('a.md', 'x'), /Bypass policies when pushing/)
  })

  it('refuses to overwrite a folder', async () => {
    const { provider } = setup({ '/content/posts/a.md': 'x' })
    await assert.rejects(provider.onPut('content/posts', 'x'), /is a folder/)
  })
})

describe('paths', () => {
  it('normalizes keys under rootPath', () => {
    const { provider } = setup({}, { rootPath: '/site/' })
    assert.equal(provider.pathFor('content/a.md'), '/site/content/a.md')
    assert.equal(provider.pathFor('/content//./a.md'), '/site/content/a.md')
    assert.equal(provider.pathFor('content\\posts\\a.md'), '/site/content/posts/a.md')
    assert.throws(() => provider.pathFor('../escape.md'), /'\.\.'/)
    assert.throws(() => provider.pathFor('content/../../x'), /'\.\.'/)
    assert.throws(() => provider.pathFor(''), /Invalid key/)
    assert.deepEqual(normalizePath('a//b/'), ['a', 'b'])
  })

  it('writes below rootPath', async () => {
    const { fake, provider } = setup({}, { rootPath: 'apps/site' })
    await provider.onPut('content/a.md', 'x')
    assert.equal(fake.file('/apps/site/content/a.md'), 'x')
  })

  it('validates options', () => {
    const base = { project: 'p', repository: 'r', branch: 'main', auth: { type: 'pat' as const, token: 't' } }
    assert.throws(() => new AzureDevOpsProvider({ ...base }), /exactly one/)
    assert.throws(() => new AzureDevOpsProvider({ ...base, organization: 'o', organizationUrl: 'https://x' }), /exactly one/)
    assert.throws(() => new AzureDevOpsProvider({ ...base, organization: 'o', branch: 'refs/heads/main' }), /short name/)
    assert.throws(() => new AzureDevOpsProvider({ ...base, organization: 'o', rootPath: '../x' }), /'\.\.'/)
    assert.throws(() => new AzureDevOpsProvider({ ...base, organization: 'o', auth: { type: 'pat', token: '' } }), /token/)
    assert.throws(() => new AzureDevOpsProvider({ ...base, organization: 'o', repository: ' ' }), /repository/)
  })
})

describe('git blob id', () => {
  const samples = ['', 'hello\n', 'Été à Paris 😀\r\n', 'x'.repeat(100000), '---\ntitle: a\n---\n']
  let git = true
  try { execFileSync('git', ['--version']) } catch { git = false }

  it('matches git hash-object', { skip: !git && 'git not installed' }, () => {
    for (const s of samples) {
      const expected = execFileSync('git', ['hash-object', '--stdin'], { input: Buffer.from(s, 'utf8') }).toString().trim()
      assert.equal(gitBlobId(s), expected)
    }
  })

  it('matches known ids', () => {
    assert.equal(gitBlobId(''), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
    assert.equal(gitBlobId('hello\n'), 'ce013625030ba8dba906f756967f9e9ca394464a')
  })
})

describe('reading the branch', () => {
  const FILES = { '/pages/home.md': '---\ntitle: Inicio\n---\n', '/pages/es/about.md': 'about', '/media/.gitkeep': '', '/README.md': 'readme' }

  it('gives the head commit', async () => {
    const { fake, provider } = setup(FILES)
    assert.equal(await provider.getHead(), fake.head().id)
  })

  it('lists every file, or the files under a path, without folders', async () => {
    const { provider } = setup(FILES)
    const all = await provider.listFiles()
    assert.deepEqual(all.map(f => f.path).sort(), ['README.md', 'media/.gitkeep', 'pages/es/about.md', 'pages/home.md'])
    assert.equal(all.find(f => f.path === 'README.md')?.objectId, gitBlobId('readme'))
    assert.deepEqual((await provider.listFiles({ path: 'pages' })).map(f => f.path).sort(), ['pages/es/about.md', 'pages/home.md'])
    assert.deepEqual(await provider.listFiles({ path: 'missing' }), [])
  })

  it('lists and reads relative to rootPath', async () => {
    const { provider } = setup({ '/site/pages/a.md': 'A', '/other.md': 'x' }, { rootPath: 'site' })
    assert.deepEqual((await provider.listFiles()).map(f => f.path), ['pages/a.md'])
    assert.equal(Buffer.from(await provider.readFile('pages/a.md') as Uint8Array).toString(), 'A')
  })

  it('lists an older commit', async () => {
    const { fake, provider } = setup(FILES)
    const before = fake.head().id
    await provider.onPut('pages/new.md', 'new')
    assert.equal((await provider.listFiles({ commitId: before })).some(f => f.path === 'pages/new.md'), false)
    assert.equal((await provider.listFiles()).some(f => f.path === 'pages/new.md'), true)
  })

  it('reads files and blobs, undefined when absent', async () => {
    const { provider } = setup(FILES)
    assert.equal(Buffer.from(await provider.readFile('pages/home.md') as Uint8Array).toString(), FILES['/pages/home.md'])
    assert.equal(await provider.readFile('pages/missing.md'), undefined)
    await assert.rejects(provider.readBlob('not-an-id'), TypeError)
  })
})

describe('binary files and push callback', () => {
  it('commits bytes unchanged, and skips an identical upload', async () => {
    const { fake, provider } = setup()
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe])
    await provider.putFile('media/logo.png', png)
    assert.deepEqual(new Uint8Array(fake.head().tree.get('/media/logo.png') as Buffer), png)
    const pushes = fake.pushes().length
    await provider.putFile('media/logo.png', png.slice())
    assert.equal(fake.pushes().length, pushes, 'same blob, no commit')
    assert.deepEqual(await provider.readFile('media/logo.png'), png)
    await provider.deleteFile('media/logo.png')
    assert.equal(fake.head().tree.has('/media/logo.png'), false)
  })

  it('reports each push with the head it replaced', async () => {
    const seen: unknown[] = []
    const { fake, provider } = setup({ '/a.md': 'a' }, { onPush: p => { seen.push(p) } })
    const first = fake.head().id
    await provider.onPut('a.md', 'b')
    const second = fake.head().id
    await provider.onDelete('a.md')
    assert.deepEqual(seen, [
      { op: 'update', path: '/a.md', oldCommitId: first, commitId: second },
      { op: 'delete', path: '/a.md', oldCommitId: second, commitId: fake.head().id }
    ])
  })

  it('reports the head the push really replaced after a conflict', async () => {
    const seen: any[] = []
    const { fake, provider } = setup({ '/a.md': 'a' }, { onPush: p => { seen.push(p) } })
    let moved = false
    fake.beforePush = f => { if (!moved) { moved = true; f.foreignCommit('/other.md', 'x') } }
    await provider.onPut('a.md', 'b')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].oldCommitId, fake.commits.get(fake.head().id)?.parent)
  })

  it('does not fail the save when onPush throws', async () => {
    const { fake, provider } = setup({}, { onPush: () => { throw new Error('index down') } })
    await provider.onPut('a.md', 'a')
    assert.equal(fake.file('/a.md'), 'a')
  })
})
