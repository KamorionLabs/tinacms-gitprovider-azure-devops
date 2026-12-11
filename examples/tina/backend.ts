// Serverless TinaCMS backend (Node.js handler, e.g. behind a Lambda Function URL with an
// adapter such as serverless-http). Editors sign in with Microsoft Entra ID; each save is
// committed with the editor as author, pushed by the single service identity.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { TinaNodeBackend, type BackendAuthProvider } from '@tinacms/datalayer'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { withCommitContext } from 'tinacms-gitprovider-azure-devops'
import databaseClient from '../tina/__generated__/databaseClient'

const tenant = process.env.AZURE_TENANT_ID!
const jwks = createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`))
const allowedGroup = process.env.CMS_EDITORS_GROUP_ID! // Entra group of editors

interface Editor { name: string, email: string }
const editors = new WeakMap<IncomingMessage, Editor>()

async function verify (req: IncomingMessage): Promise<Editor | undefined> {
  const header = req.headers.authorization
  if (header?.startsWith('Bearer ') !== true) return undefined
  try {
    const { payload } = await jwtVerify(header.slice(7), jwks, {
      issuer: `https://login.microsoftonline.com/${tenant}/v2.0`,
      audience: process.env.CMS_API_CLIENT_ID,
    })
    const groups = (payload.groups as string[] | undefined) ?? []
    if (!groups.includes(allowedGroup)) return undefined
    return { name: String(payload.name ?? payload.preferred_username), email: String(payload.preferred_username ?? payload.email) }
  } catch {
    return undefined
  }
}

const authProvider: BackendAuthProvider = {
  isAuthorized: async (req) => editors.has(req)
    ? { isAuthorized: true }
    : { isAuthorized: false, errorCode: 401, errorMessage: 'Unauthorized' },
}

const tina = TinaNodeBackend({ authProvider, databaseClient })

export async function handler (req: IncomingMessage, res: ServerResponse): Promise<void> {
  const editor = await verify(req)
  if (editor === undefined) return await tina(req, res) // TinaCMS answers 401 where needed
  editors.set(req, editor)
  await withCommitContext({ author: editor, trailers: { 'Edited-by': editor.email } }, () => tina(req, res))
}
