# tinacms-gitprovider-azure-devops — specification

A TinaCMS **Git provider** that writes content edits to an **Azure Repos** (Azure DevOps Services or
Azure DevOps Server) repository. Self-hosted TinaCMS only ships a GitHub provider
(`tinacms-gitprovider-github`); its `GitProvider` interface is public and small, so a provider for
another host is a standalone package, not a fork of TinaCMS.

Status: implemented in v0.1.0 (2026-12-11); see "Implementation notes" at the end. License: Apache-2.0 (same as the TinaCMS providers).
npm name `tinacms-gitprovider-azure-devops` was free on 2026-12-11. Upstreaming to the TinaCMS
monorepo can be proposed once it is stable.

## 1. Context: the interface

From `@tinacms/graphql` / `@tinacms/datalayer` (2026-12):

```ts
export interface GitProvider {
  onPut: (key: string, value: string) => Promise<void>
  onDelete: (key: string) => Promise<void>
}
```

- `key` is the file path relative to the content root, as TinaCMS knows it (for example
  `content/pages/home.md`); `value` is the full new text content of the file.
- TinaCMS calls `onPut` / `onDelete` once per saved or deleted document, after updating its index
  (the `databaseAdapter`). Media uploads do **not** go through the Git provider (they use a media
  store); see 9.
- The reference implementation (`GitHubProvider`) takes `owner`, `repo`, `token`, `branch`,
  `commitMessage`, `rootPath`; reads the current blob SHA, then creates or updates the file, and
  throws when deleting a missing file. This provider mirrors that behaviour.

## 2. Goals and non-goals

Goals:

- One commit per `onPut` / `onDelete` on a configured branch, through the Azure DevOps REST API
  (no git binary, no clone), usable from AWS Lambda, Azure Functions or any Node.js ≥ 20 host.
- Authentication with **no stored secret** when possible: Microsoft Entra access tokens from a
  service principal or managed identity, including workload identity federation (for example an
  AWS Lambda exchanging an AWS-issued web identity token); PAT as a fallback.
- Editor attribution: commits can carry the signed-in editor as author while the service identity
  pushes, so one Azure DevOps licence serves every editor.
- Safe under concurrent edits (optimistic concurrency on the branch head, retries).
- No-op saves create no commit.

Non-goals (v1): media storage, pull-request based publishing, multi-file atomic commits (the
interface is per file), Git LFS.

## 3. Public API

```ts
import { AzureDevOpsProvider, withCommitContext } from 'tinacms-gitprovider-azure-devops'

const gitProvider = new AzureDevOpsProvider({
  organization: 'acme',              // or organizationUrl for Azure DevOps Server
  organizationUrl: undefined,        // e.g. 'https://ado.example.com/tfs/DefaultCollection'
  project: 'Websites',
  repository: 'acme-site-content',   // name or GUID
  branch: 'staging',                 // short name; refs/heads/ is added
  rootPath: undefined,               // optional prefix inside the repository
  auth: { type: 'bearer', getToken: () => credential.getToken(ADO_SCOPE).then(t => t.token) },
  // or auth: { type: 'pat', token: process.env.ADO_PAT }
  commitMessage: ({ op, path }) => `${op === 'delete' ? 'Delete' : 'Update'} ${path} (TinaCMS)`,
  apiVersion: '7.1',
  maxConflictRetries: 5,
  requestTimeoutMs: 15000,
  fetch: globalThis.fetch,           // injectable for tests and proxies
  logger: undefined,                 // optional { debug, info, warn, error }
})
```

- `ADO_SCOPE` = `499b84ac-1321-427f-aa17-267ca6975798/.default` (the Azure DevOps resource);
  export it as a constant.
- `getToken` is called per request batch and may cache; the provider never persists tokens.
- Validation at construction: required fields, `branch` without `refs/heads/`, `rootPath` without
  `..`.

### 3.1 Editor attribution

The interface carries no user context, so the host passes it through `AsyncLocalStorage`:

```ts
await withCommitContext(
  { author: { name: user.name, email: user.email }, trailers: { 'Edited-by': user.email } },
  () => tinaBackendHandler(req, res),
)
```

Inside `onPut` / `onDelete`, the provider reads the context (if any) and sets the commit `author`
(the pusher stays the service identity) and appends trailers to the message. Without context the
author is left to Azure DevOps (the pushing identity). Also accept an optional
`commitInfo({ op, path })` option for hosts that resolve the user differently.

## 4. Algorithm

Paths: `path = '/' + join(rootPath, key)`, normalized, forward slashes, no `..`, no trailing slash.

### 4.1 `onPut(key, value)`

1. `GET .../git/repositories/{repo}/refs?filter=heads/{branch}` → `headId` (branch must exist; if
   not, fail with a clear error; branch creation is out of scope).
2. `GET .../items?path={path}&versionDescriptor.versionType=commit&versionDescriptor.version={headId}&includeContent=false`
   → 200 with `objectId` (existing blob) or 404 (new file).
3. Compute the git blob id of `value` (`sha1("blob " + byteLength + "\0" + utf8Bytes)`). If it
   equals the existing `objectId`: return without pushing (no-op).
4. `POST .../pushes` with:

```json
{
  "refUpdates": [{ "name": "refs/heads/<branch>", "oldObjectId": "<headId>" }],
  "commits": [{
    "comment": "<message + trailers>",
    "author": { "name": "...", "email": "...", "date": "<ISO now>" },
    "changes": [{
      "changeType": "add | edit",
      "item": { "path": "<path>" },
      "newContent": { "content": "<base64 of UTF-8 value>", "contentType": "base64encoded" }
    }]
  }]
}
```

   `add` when step 2 returned 404, `edit` otherwise. Base64 keeps bytes and line endings intact.
5. On a stale head (HTTP 409, or the TF401028 "reference has already been updated" error), go back
   to step 1, up to `maxConflictRetries` with jittered backoff; then fail with a `ConflictError`.

### 4.2 `onDelete(key)`

Steps 1–2; if the file does not exist, throw `FileNotFoundError` (same contract as the GitHub
provider). Otherwise push a single `delete` change (no `newContent`), with the same conflict loop.

### 4.3 HTTP behaviour

- `api-version` on every call. Base URL `https://dev.azure.com/{organization}/{project}/_apis`, or
  `organizationUrl` for Azure DevOps Server.
- Auth header: `Authorization: Bearer <token>` or `Basic base64(":" + pat)`.
- Retries: 429 and 503 honour `Retry-After` (Azure DevOps throttling); other 5xx retried with
  backoff (3 attempts); 401/403 never retried.
- Errors are typed (`AzureDevOpsError` with `status`, Azure DevOps `typeKey` / `message`,
  request id from `ActivityId` / `X-TFS-Session`), and never include the token.

## 5. Permissions and repository setup (documented)

- The pushing identity (service principal / managed identity added to the organization) needs an
  access level that includes Repos (**Basic**; Stakeholder has no Repos access) and, on the content
  repository, **Read** and **Contribute**.
- Branch policies (required reviewers, build validation) reject direct pushes (TF402455). Content
  branches must have no such policy, or the identity needs "Bypass policies when pushing"; document
  the trade-off and recommend a dedicated content repository with one branch per environment.
- Token acquisition examples in the README:
  - Azure: `@azure/identity` `ManagedIdentityCredential` / `ClientSecretCredential`;
  - AWS: `ClientAssertionCredential` fed by an AWS-issued web identity token (outbound identity
    federation) or another OIDC token, trusted by a federated credential on the Entra application;
  - local development: PAT.

## 6. Tests

- Unit tests with a mocked `fetch` (undici `MockAgent` or msw): add, edit, no-op, delete, delete of
  a missing file, conflict then success, conflict exhaustion, 429 with `Retry-After`, 401, path
  normalization (`rootPath`, leading slashes, `..` rejected), base64 round-trip of non-ASCII and
  CRLF content, attribution through `withCommitContext`, blob-id computation against `git
  hash-object` fixtures.
- Integration tests against a real repository, enabled only when `ADO_ORG`, `ADO_PROJECT`,
  `ADO_REPO`, `ADO_BRANCH` and a token are set: create, edit, no-op, delete, and two concurrent
  `onPut` calls on different files both land.
- TinaCMS end-to-end example: `createDatabase({ gitProvider: new AzureDevOpsProvider(...),
  databaseAdapter: <any abstract-level v1> })`, save a document through the Tina backend, verify
  the commit, its author and its content.

## 7. Deliverables

- TypeScript, ESM and CJS builds, type definitions, Node.js ≥ 20, no runtime dependency beyond
  `fetch` (optional peer: `@azure/identity` for the examples only).
- README: setup, permissions, branch policies, authentication recipes (Azure, AWS, PAT),
  attribution, limits, and a full self-hosted TinaCMS example (backend handler on a serverless
  function, `databaseAdapter`, auth provider).
- CI: lint, unit tests, optional integration job behind secrets, npm publish with provenance.

## 8. Security notes

- Least privilege: one identity per site or per content repository; Contribute on that repository
  only.
- The provider writes only below `rootPath` and refuses paths that escape it.
- Tokens are fetched per call through `getToken`, kept in memory only, and redacted from logs and
  errors.
- The Tina backend that calls the provider must authenticate and authorize editors itself; the
  provider trusts its caller.

## 9. Related components (out of scope here)

- **Auth provider**: a TinaCMS `AbstractAuthProvider` validating Microsoft Entra ID tokens and group
  membership (separate package or example).
- **Media store**: self-hosted TinaCMS stores media through a media store, not the Git provider.
  Options: an S3 media store (exists), or a future Azure Repos media store committing images to the
  content repository so static builds keep local images.
- **Index**: `dynamodb-level/v1` (sibling project, `dynamodb-level` >= 0.2.0) or any `abstract-level` v1 database.

## 10. Roadmap

- Batch several changes into one commit when TinaCMS exposes multi-document saves.
- Optional pull-request mode (push to a work branch, open or update a PR).
- Azure DevOps Server versions and `api-version` matrix in CI.

## 11. Implementation notes (v0.1.0)

- **Commit message info**: `op` is `create`, `update` or `delete` (not put/delete), so the default
  message says Create, Update or Delete. `commitMessage` also accepts a plain string, like the
  GitHub provider.
- **Ref filter**: `filter=heads/<branch>` is a prefix match; the provider picks the exact ref
  (`main` vs `main-old`).
- **Items**: requested with `$format=json` and `includeContent=false`; a folder at the target path
  is refused.
- **203 sign-in page**: an invalid or expired credential gets HTTP 203 with HTML, not 401; reported
  as an `AzureDevOpsError` with status 401.
- **TF402455** (branch policy) errors get a hint about policies and the bypass permission.
- **Serialization**: one instance runs its operations one after the other; cross-instance races
  go through the conflict loop. Unit test: 9 concurrent saves over 3 instances all land.
- **No-op after a race**: if a concurrent commit wrote the same content, the retry sees the same
  blob and stops without pushing.
- **Trailers**: keys limited to `[A-Za-z0-9-]+`, values without line breaks (no trailer
  injection).
- **Tokens**: `getToken` is called once per attempt of an operation; tokens never appear in errors
  or logs.
- **Dual package**: the ESM and CJS builds each hold their own `AsyncLocalStorage`; documented.
- **Tests run** (Node 25): 30 unit tests against an in-memory model of the refs, items and pushes
  endpoints (including 409 TF401028, 429/503 with `Retry-After`, 203, network errors), blob ids
  checked against `git hash-object`, and one TinaCMS end-to-end test (`@tinacms/graphql` 4.1.0:
  update, unchanged save, create, delete through GraphQL mutations, editor as author).
- **Integration test on Azure DevOps Services** (2026-12-11, Entra bearer token of a user account,
  dedicated branch without policies): 2/2. Checked in the repository afterwards: the attributed
  commit has the context author and the pushing identity as committer, its message keeps the
  trailer, the unchanged save produced no commit, the stored bytes (accents, emoji, CRLF) match,
  and one of the two concurrent saves went through the conflict retry (`attempt: 1`). Note: the
  commit *list* API returns only the first line of a message; `GET commits/{id}` returns it whole.
- **Examples**: `examples/tina` (database, Entra token on Azure and on AWS through
  `sts:GetWebIdentityToken` + `ClientAssertionCredential`, backend handler with Entra sign-in).
  They are not compiled in CI; the AWS federation recipe needs a check against a real account.
