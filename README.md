# tinacms-gitprovider-azure-devops

A [TinaCMS](https://tina.io/docs/self-hosted/overview) Git provider that commits content edits to
**Azure Repos**, on Azure DevOps Services or Azure DevOps Server.

Self-hosted TinaCMS ships a GitHub provider only. Its `GitProvider` interface has two methods,
`onPut` and `onDelete`, so this provider is a standalone package and TinaCMS needs no fork.

- One commit per save or delete, through the Azure DevOps REST API: no git binary, no clone. It
  runs on AWS Lambda, Azure Functions or any Node.js 20+ host.
- No stored secret when you use Microsoft Entra tokens from a managed identity or workload identity
  federation, including from AWS. A PAT also works.
- Commits can carry the signed-in editor as author while one service identity pushes, so a single
  Azure DevOps licence serves every editor.
- Safe under concurrent edits: optimistic concurrency on the branch head, with retries.
- Saving unchanged content creates no commit.
- No runtime dependency.

## Install

```sh
npm install tinacms-gitprovider-azure-devops
```

## Use

```ts
// tina/database.ts
import { createDatabase, createLocalDatabase } from '@tinacms/datalayer'
import { AzureDevOpsProvider } from 'tinacms-gitprovider-azure-devops'
import { DynamoDBLevel } from 'dynamodb-level/v1' // or any abstract-level v1 database

export default process.env.TINA_PUBLIC_IS_LOCAL === 'true'
  ? createLocalDatabase()
  : createDatabase({
      gitProvider: new AzureDevOpsProvider({
        organization: 'acme',
        project: 'Websites',
        repository: 'acme-site-content',
        branch: 'main',
        auth: { type: 'bearer', getToken },     // see "Authentication"
      }),
      databaseAdapter: new DynamoDBLevel({ tableName: 'cms-index', namespace: 'acme-site:main' }),
      namespace: 'main',
    })
```

A complete serverless setup is in [`examples/tina`](examples/tina): database, Entra token for
Azure and for AWS, and a backend handler that signs editors in with Entra ID and attributes their
commits.

## Options

| Option | Default | |
|---|---|---|
| `organization` | | Azure DevOps Services organization (`https://dev.azure.com/{organization}`) |
| `organizationUrl` | | Collection URL for Azure DevOps Server, e.g. `https://ado.example.com/tfs/DefaultCollection`. Give this or `organization` |
| `project` | required | name or id |
| `repository` | required | name or id |
| `branch` | required | short name (`main`, not `refs/heads/main`). The branch must exist |
| `rootPath` | none | prefix inside the repository, e.g. `apps/site` |
| `auth` | required | `{ type: 'bearer', getToken }` or `{ type: 'pat', token }` |
| `commitMessage` | `Update <path> (TinaCMS)` | string, or `({ op, path, key }) => string`, with `op` one of `create`, `update`, `delete` |
| `commitInfo` | none | `({ op, path, key }) => ({ author, trailers })`, used when no `withCommitContext` is active |
| `apiVersion` | `7.1` | Azure DevOps REST API version |
| `maxConflictRetries` | `5` | pushes retried when another client moved the branch |
| `maxRequestAttempts` | `4` | attempts per HTTP call on 429, 5xx and network errors |
| `requestTimeoutMs` | `15000` | per HTTP call |
| `maxRetryAfterMs` | `30000` | cap on a `Retry-After` wait |
| `fetch` | `globalThis.fetch` | for tests or a proxy-aware `fetch` |
| `logger` | none | `{ debug, info, warn, error }`, each `(message, data)` |
| `onPush` | none | `({ op, path, oldCommitId, commitId }) => void`, after each push. An error it throws is logged, never fails the save |

## Beyond the GitProvider interface

TinaCMS only calls `onPut` and `onDelete`. A backend that needs more of the branch, for example to
rebuild its index from the repository or to store images next to the content, can use:

| Method | |
|---|---|
| `getHead()` | commit id of the head of the branch |
| `listFiles({ path?, commitId? })` | files under `path` (relative to `rootPath`, default all) at `commitId` (default the head): `[{ path, objectId }]`, paths relative to `rootPath` |
| `readBlob(objectId)` | bytes of a blob listed by `listFiles` |
| `readFile(key, { commitId? })` | bytes of `key`, or `undefined` when absent |
| `putFile(key, content)` | commits a string or a `Uint8Array` (an image), with the same rules as `onPut`: author, retries, no commit when unchanged |
| `deleteFile(key)` | same as `onDelete` |

`onPush` tells the backend which head each of its commits replaced. When `oldCommitId` is the
commit the index was built from, the index is still in step with the branch after the save; when
it is not, someone else committed in between and the index should be rebuilt.

## How a save works

For `onPut(key, value)`:

1. Read the branch head (`GET refs`). The ref filter matches prefixes, so the provider picks the
   exact `refs/heads/<branch>`.
2. Read the file's blob id at that commit (`GET items`), or learn that it does not exist.
3. Compute the git blob id of the new content. If it equals the current one, stop: no commit.
4. Push one commit (`POST pushes`) with `oldObjectId` set to the head read in step 1, so the push
   fails if anyone else pushed in between. The change is `add` or `edit`, and the content is sent
   base64-encoded, which keeps bytes and line endings intact.
5. If the branch moved (HTTP 409, TF401028), start again from step 1 after a jittered backoff, up
   to `maxConflictRetries` times, then throw `ConflictError`.

`onDelete(key)` does the same with a `delete` change and throws `FileNotFoundError` when the file
does not exist, like the GitHub provider.

Paths are `'/' + rootPath + key`, with backslashes turned into slashes and empty or `.` segments
dropped. A key containing `..` is refused, so the provider never writes outside `rootPath`.

Operations of one provider instance run one after the other. Several instances, for example
concurrent Lambda invocations, are reconciled by the conflict loop.

HTTP behaviour:

- 429 and 503 honour `Retry-After`. Other 5xx and network errors are retried with backoff.
- 401 and 403 are never retried.
- Azure DevOps answers an invalid or expired credential with HTTP 203 and a sign-in page. The
  provider reports that as an authentication failure (status 401).
- Errors are `AzureDevOpsError`, with `status`, `operation`, the Azure DevOps `typeKey` and
  `activityId` for support requests. They never contain the token.

## Editor attribution

The `GitProvider` interface carries no user, so the host passes the editor through
`AsyncLocalStorage`:

```ts
import { withCommitContext } from 'tinacms-gitprovider-azure-devops'

await withCommitContext(
  { author: { name: user.name, email: user.email }, trailers: { 'Edited-by': user.email } },
  () => tinaHandler(req, res),
)
```

Every `onPut` or `onDelete` called inside it, at any depth, sets the commit author and appends
the trailers to the message. The pusher, and so the committer, stays the service identity.
Without a context, Azure DevOps records the service identity as author.

Trailer keys must match `[A-Za-z0-9-]+` and values cannot contain line breaks; other trailers are
dropped.

Import `withCommitContext` and the provider from the same build. If a process loads both the ESM
and the CJS build, each has its own context store.

## Authentication

The provider asks `getToken()` for a token at each operation and keeps it in memory only.
`@azure/identity` credentials cache tokens and refresh them before expiry. The scope is exported
as `ADO_SCOPE` (`499b84ac-1321-427f-aa17-267ca6975798/.default`).

**On Azure** (Functions, App Service, Container Apps): use the host's managed identity.

```ts
import { ManagedIdentityCredential } from '@azure/identity'
const credential = new ManagedIdentityCredential()
const getToken = async () => (await credential.getToken(ADO_SCOPE)).token
```

**On AWS** (Lambda), without a secret: AWS outbound identity federation. STS signs a JWT for the
Lambda role (`GetWebIdentityToken`). An Entra app registration trusts that token through a
federated credential, and `ClientAssertionCredential` exchanges it for an Azure DevOps token. See
[`examples/tina/azure-token.ts`](examples/tina/azure-token.ts). Set the federated credential's
issuer, subject and audience (`api://AzureADTokenExchange`) from the claims of a real token:
the issuer is specific to your AWS account. Any other OIDC token your platform issues works the
same way.

**With a client secret** (`ClientSecretCredential`): works anywhere. Keep the secret in a secrets
manager.

**Local development:** `{ type: 'pat', token: process.env.ADO_PAT }`, with a PAT limited to
*Code (Read & write)*.

## Permissions and repository setup

- Add the service principal or managed identity to the Azure DevOps organization with an access
  level that includes Repos: **Basic**. Stakeholder has no Repos access.
- On the content repository, grant it **Read** and **Contribute**, and nothing else.
- **Branch policies** (required reviewers, build validation) reject direct pushes with TF402455.
  Either keep the content branches free of policies, or grant the identity *Bypass policies when
  pushing*. The latter lets the identity bypass review on that branch, so we recommend a
  dedicated content repository, one branch per environment, and no bypass.
- Editors need no Azure DevOps licence: only the service identity talks to Azure DevOps.
  Authenticate and authorize editors in the TinaCMS backend (for example with Entra ID groups, as
  in [`examples/tina/backend.ts`](examples/tina/backend.ts)). The provider trusts its caller.

## Limits

- One file per commit: the `GitProvider` interface is per file.
- No media store: self-hosted TinaCMS stores media through a media store, not the Git provider.
  To keep images in the repository, write a media store whose backend calls `putFile`,
  `deleteFile` and `listFiles`.
- No Git LFS, no pull-request mode yet. The branch must exist: the provider does not create it.

## Development

```sh
npm install
npm test             # unit tests on an in-memory Azure Repos model, and TinaCMS end to end
npm run build        # ESM, CJS and type declarations
```

`npm run test:integration` runs against a real repository when `ADO_ORG` (or `ADO_ORG_URL`),
`ADO_PROJECT`, `ADO_REPO`, `ADO_BRANCH` and `ADO_PAT` (or `ADO_TOKEN`) are set. It writes and
deletes files under `ADO_ROOT`, by default `tinacms-gitprovider-it/<run id>`.
Locally, an Entra token from the Azure CLI is enough:
`ADO_TOKEN=$(az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798 --query accessToken -o tsv)`.

In CI, the `integration` job runs on `main` with no secret: GitHub OIDC gives an Entra token to an
app registration whose federated credential trusts `refs/heads/main` of this repository. To set
it up for your own fork:

1. Create the app registration, its service principal and a federated credential
   (issuer `https://token.actions.githubusercontent.com`, subject
   `repo:<owner>/<repo>:ref:refs/heads/main`, audience `api://AzureADTokenExchange`). It needs
   no Microsoft Graph permission.
2. Prepare the Azure DevOps organization, as an organization owner:
   `scripts/setup-ado-test-repo.sh <org> <project> <repo> <service-principal-object-id>`. It
   creates the project and the repository with a `main` branch, and adds the service principal
   with Basic access as project Contributor.
3. Set the repository variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `ADO_ORG`, `ADO_PROJECT`,
   `ADO_REPO` and `ADO_BRANCH`. The job is skipped while `AZURE_CLIENT_ID` is empty.

## License

Apache-2.0
