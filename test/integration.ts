// Against a real Azure Repos repository. Skipped unless ADO_ORG (or ADO_ORG_URL), ADO_PROJECT,
// ADO_REPO, ADO_BRANCH and ADO_PAT (or ADO_TOKEN, an Entra access token) are set.
// Writes and deletes files under ADO_ROOT (default `tinacms-gitprovider-it/<run id>`).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AzureDevOpsProvider, FileNotFoundError, withCommitContext } from '../src/index.js'

// CI passes unset variables as empty strings: treat them as absent.
const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => k.startsWith('ADO_') && v !== '')) as Record<string, string | undefined>
const configured = (env.ADO_ORG ?? env.ADO_ORG_URL) !== undefined && env.ADO_PROJECT !== undefined &&
  env.ADO_REPO !== undefined && env.ADO_BRANCH !== undefined && (env.ADO_PAT ?? env.ADO_TOKEN) !== undefined

describe('Azure Repos integration', { skip: !configured && 'ADO_* variables not set' }, () => {
  const run = Date.now().toString(36)
  const make = () => new AzureDevOpsProvider({
    ...(env.ADO_ORG_URL !== undefined ? { organizationUrl: env.ADO_ORG_URL } : { organization: env.ADO_ORG }),
    project: env.ADO_PROJECT as string,
    repository: env.ADO_REPO as string,
    branch: env.ADO_BRANCH as string,
    rootPath: env.ADO_ROOT ?? `tinacms-gitprovider-it/${run}`,
    auth: env.ADO_PAT !== undefined
      ? { type: 'pat', token: env.ADO_PAT }
      : { type: 'bearer', getToken: () => env.ADO_TOKEN as string },
    logger: { info: (m, d) => console.log(m, d), warn: (m, d) => console.warn(m, d) }
  })

  it('creates, edits, skips a no-op, deletes', async () => {
    const provider = make()
    await withCommitContext({ author: { name: 'Integration Test', email: 'it@example.com' }, trailers: { 'Run-id': run } },
      () => provider.onPut('a.md', '---\ntitle: Été 😀\n---\r\n'))
    await provider.onPut('a.md', 'edited\n')
    await provider.onPut('a.md', 'edited\n')
    await provider.onDelete('a.md')
    await assert.rejects(provider.onDelete('a.md'), FileNotFoundError)
  })

  it('lands two concurrent saves from two instances', async () => {
    const [p1, p2] = [make(), make()]
    await Promise.all([p1.onPut('b.md', 'b'), p2.onPut('c.md', 'c')])
    await p1.onDelete('b.md')
    await p2.onDelete('c.md')
  })

  it('lists, reads, commits bytes and reports pushes', async () => {
    const pushes: Array<{ oldCommitId: string, commitId: string }> = []
    const p = make()
    const tracked = new AzureDevOpsProvider({
      ...(env.ADO_ORG_URL !== undefined ? { organizationUrl: env.ADO_ORG_URL } : { organization: env.ADO_ORG }),
      project: env.ADO_PROJECT as string,
      repository: env.ADO_REPO as string,
      branch: env.ADO_BRANCH as string,
      rootPath: p.rootPath,
      auth: env.ADO_PAT !== undefined ? { type: 'pat', token: env.ADO_PAT } : { type: 'bearer', getToken: () => env.ADO_TOKEN as string },
      onPush: push => { pushes.push(push) }
    })
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80])
    const before = await tracked.getHead()
    await tracked.putFile('media/x.png', png)
    await tracked.onPut('pages/d.md', 'd\n')
    assert.equal(pushes.length, 2)
    assert.equal(pushes[0].oldCommitId, before)
    assert.equal(pushes[1].oldCommitId, pushes[0].commitId)
    assert.equal(await tracked.getHead(), pushes[1].commitId)

    const files = await tracked.listFiles()
    assert.deepEqual(files.map(f => f.path).sort(), ['media/x.png', 'pages/d.md'])
    assert.deepEqual(await tracked.readFile('media/x.png'), png)
    assert.deepEqual((await tracked.listFiles({ path: 'pages' })).map(f => f.path), ['pages/d.md'])
    assert.deepEqual(await tracked.listFiles({ commitId: before }), [])
    assert.equal(await tracked.readFile('pages/none.md'), undefined)

    await tracked.deleteFile('media/x.png')
    await tracked.deleteFile('pages/d.md')
  })
})

