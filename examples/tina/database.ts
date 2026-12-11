// tina/database.ts — self-hosted TinaCMS with content in Azure Repos and the index in DynamoDB.
// Any abstract-level v1 database works as databaseAdapter (MongoDB, Upstash Redis, ...).
import { createDatabase, createLocalDatabase } from '@tinacms/datalayer'
import { DynamoDBLevel } from 'dynamodb-level/v1' // TinaCMS needs the abstract-level 1 entry point
import { AzureDevOpsProvider } from 'tinacms-gitprovider-azure-devops'
import { getAzureDevOpsToken } from './azure-token'

const isLocal = process.env.TINA_PUBLIC_IS_LOCAL === 'true'
const branch = process.env.CONTENT_BRANCH ?? 'main'

export default isLocal
  ? createLocalDatabase()
  : createDatabase({
      gitProvider: new AzureDevOpsProvider({
        organization: process.env.ADO_ORG!,
        project: process.env.ADO_PROJECT!,
        repository: process.env.ADO_REPO!,
        branch,
        auth: { type: 'bearer', getToken: getAzureDevOpsToken },
      }),
      databaseAdapter: new DynamoDBLevel({
        tableName: process.env.CMS_INDEX_TABLE!,
        namespace: `${process.env.ADO_REPO}:${branch}`,
      }),
      namespace: branch,
    })
