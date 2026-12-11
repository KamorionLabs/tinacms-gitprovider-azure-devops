// End to end with the TinaCMS data layer: saves made through GraphQL mutations become commits.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryLevel } from 'memory-level'
import { buildSchema, createDatabase, FilesystemBridge, resolve } from '@tinacms/graphql'
import { AzureDevOpsProvider, withCommitContext } from '../src/index.js'
import { FakeAzureRepos } from './fake-azure-repos.js'

const config: any = {
  schema: {
    collections: [{
      name: 'post',
      path: 'content/posts',
      format: 'md',
      fields: [
        { type: 'string', name: 'title', isTitle: true, required: true },
        { type: 'rich-text', name: 'body', isBody: true }
      ]
    }]
  }
}

describe('TinaCMS end to end', () => {
  it('commits creates, updates and deletes with the editor as author', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tina-ado-'))
    const initial = '---\ntitle: Hello\n---\n\nFirst post\n'
    mkdirSync(join(root, 'content/posts'), { recursive: true })
    writeFileSync(join(root, 'content/posts/hello.md'), initial)

    const fake = new FakeAzureRepos('/acme/web/_apis/git/repositories/content', { '/site/content/posts/hello.md': initial })
    const gitProvider = new AzureDevOpsProvider({
      organization: 'acme', project: 'web', repository: 'content', branch: 'main', rootPath: 'site',
      auth: { type: 'bearer', getToken: () => 'token' }, fetch: fake.fetch
    })

    try {
      const database = createDatabase({
        bridge: new FilesystemBridge(root), databaseAdapter: new MemoryLevel(), gitProvider, namespace: 'main'
      } as any)
      const { graphQLSchema, tinaSchema, lookup } = await buildSchema(config)
      await database.indexContent({ graphQLSchema, tinaSchema, lookup } as any)

      const run = (query: string, variables: object = {}) => withCommitContext(
        { author: { name: 'Ada Editor', email: 'ada@example.com' }, trailers: { 'Edited-by': 'ada@example.com' } },
        async () => {
          const res = await resolve({ database, query, variables })
          assert.equal(res.errors, undefined, JSON.stringify(res.errors))
          return res
        }
      )

      // Like the editor, send the whole document: TinaCMS replaces the file with the params.
      const update = 'mutation ($params: PostMutation!) { updatePost(relativePath: "hello.md", params: $params) { title } }'
      const params = { title: 'Hello again', body: { type: 'root', children: [{ type: 'p', children: [{ type: 'text', text: 'First post' }] }] } }
      await run(update, { params })
      const updated = fake.file('/site/content/posts/hello.md') as string
      assert.match(updated, /title: Hello again/)
      assert.match(updated, /First post/)
      assert.deepEqual(fake.head().changes, [{ changeType: 'edit', path: '/site/content/posts/hello.md' }])
      assert.equal(fake.head().author?.email, 'ada@example.com')
      assert.match(fake.head().comment, /Edited-by: ada@example.com$/)

      const pushes = fake.pushes().length
      await run(update, { params })
      assert.equal(fake.pushes().length, pushes, 'saving the same content creates no commit')

      await run('mutation { createPost(relativePath: "new.md", params: { title: "New" }) { title } }')
      assert.match(fake.file('/site/content/posts/new.md') as string, /title: New/)
      assert.deepEqual(fake.head().changes, [{ changeType: 'add', path: '/site/content/posts/new.md' }])

      await run('mutation { deleteDocument(collection: "post", relativePath: "new.md") { __typename } }')
      assert.equal(fake.file('/site/content/posts/new.md'), undefined)
      assert.deepEqual(fake.head().changes, [{ changeType: 'delete', path: '/site/content/posts/new.md' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
