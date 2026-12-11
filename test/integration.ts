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
})
