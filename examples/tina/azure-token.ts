// Microsoft Entra access tokens for Azure DevOps, without a stored secret.
import { ClientAssertionCredential, ManagedIdentityCredential } from '@azure/identity'
import { STSClient, GetWebIdentityTokenCommand } from '@aws-sdk/client-sts'
import { ADO_SCOPE } from 'tinacms-gitprovider-azure-devops'

// On Azure (Functions, App Service, Container Apps): the managed identity of the host.
const managedIdentity = () => new ManagedIdentityCredential()

// On AWS Lambda: AWS outbound identity federation. STS signs a JWT for the Lambda role, and an
// Entra app registration trusts it through a federated credential (issuer = the account's
// outbound federation issuer URL, subject = the role, audience = api://AzureADTokenExchange).
// Enable it once per account with `aws iam enable-outbound-web-identity-federation`, then read
// the issuer and the claims of a sample token before creating the federated credential.
const sts = new STSClient({})
const awsFederated = () => new ClientAssertionCredential(
  process.env.AZURE_TENANT_ID!,
  process.env.AZURE_CLIENT_ID!,
  async () => {
    const res = await sts.send(new GetWebIdentityTokenCommand({
      Audience: ['api://AzureADTokenExchange'],
      SigningAlgorithm: 'RS256',
      DurationSeconds: 300,
    }))
    return res.WebIdentityToken!
  },
)

const credential = process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined ? awsFederated() : managedIdentity()

/** @azure/identity caches the token and refreshes it before expiry. */
export async function getAzureDevOpsToken (): Promise<string> {
  const token = await credential.getToken(ADO_SCOPE)
  return token.token
}
