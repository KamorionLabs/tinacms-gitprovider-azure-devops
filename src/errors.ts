export interface AzureDevOpsErrorDetails {
  /** HTTP status, or 0 for a network error or timeout. */
  status: number
  /** Operation that failed, for example `GET refs` or `POST pushes`. */
  operation: string
  /** Azure DevOps exception type, for example `GitReferenceStaleException`. */
  typeKey?: string
  /** Request id from the `ActivityId` or `X-TFS-Session` response header. */
  activityId?: string
  cause?: unknown
}

/** An Azure DevOps REST call failed. Never carries the token. */
export class AzureDevOpsError extends Error {
  readonly status: number
  readonly operation: string
  readonly typeKey?: string
  readonly activityId?: string

  constructor (message: string, details: AzureDevOpsErrorDetails) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined)
    this.name = 'AzureDevOpsError'
    this.status = details.status
    this.operation = details.operation
    this.typeKey = details.typeKey
    this.activityId = details.activityId
  }
}

/** The branch kept moving: the push lost the race `maxConflictRetries + 1` times. */
export class ConflictError extends AzureDevOpsError {
  constructor (message: string, details: AzureDevOpsErrorDetails) {
    super(message, details)
    this.name = 'ConflictError'
  }
}

/** `onDelete` on a file that does not exist on the branch (same contract as the GitHub provider). */
export class FileNotFoundError extends Error {
  readonly path: string

  constructor (path: string, where: string) {
    super(`Could not find file ${path} in ${where}`)
    this.name = 'FileNotFoundError'
    this.path = path
  }
}
