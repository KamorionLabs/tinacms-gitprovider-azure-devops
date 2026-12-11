import { AsyncLocalStorage } from 'node:async_hooks'

export interface CommitAuthor {
  name: string
  email: string
}

/** Who a commit should be attributed to, and extra trailers for its message. */
export interface CommitContext {
  author?: CommitAuthor
  /** Appended to the commit message as `Key: value` lines, for example `{ 'Edited-by': email }`. */
  trailers?: Record<string, string>
}

const storage = new AsyncLocalStorage<CommitContext>()

/**
 * Runs `fn` with a commit context. Every `onPut` / `onDelete` called inside it, at any depth,
 * attributes its commit to `context.author` while the service identity still pushes.
 *
 * ```ts
 * await withCommitContext({ author: { name: user.name, email: user.email } }, () => handler(req, res))
 * ```
 */
export function withCommitContext<T> (context: CommitContext, fn: () => T): T {
  return storage.run(context, fn)
}

/** The commit context of the current async call chain, if any. */
export function getCommitContext (): CommitContext | undefined {
  return storage.getStore()
}
