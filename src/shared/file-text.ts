/** Human project members only. Every action takes conversationId and requestId.
 * No background submission, downloads, polling or renderer-supplied content.
 *
 * fileText.options {} -> FileTextOptions, on manual open or refresh.
 * fileText.request {right: 'write'|'read', confirmed: true} registers only this
 *   device with the owner for 30 minutes. It does not grant any rights.
 * fileText.select {path} -> FileTextSelection, owner chooses one existing
 *   relative UTF-8 .md/.txt file in the current workspace.
 * fileText.grant {selectionId, version, deviceId, confirmed: true} grants this
 *   one file to a different trusted owner device for delegated submissions only.
 * fileText.delegate {grantId, applicationId, confirmed: true} on that device
 *   delegates a write-only submission to a registered member device.
 * fileText.revoke {grantId, confirmed: true} revokes that grant and its chain.
 * fileText.submit {grantId, replyId, confirmed: true} signs a member's own
 *   already-sent project text reply to a human message by the owner.
 * fileText.preview {selectionId, version, replyId} -> FileTextReview.
 * fileText.accept {id, version, evidence} -> FileTextReview.
 * fileText.commit {id, version, confirmed: true} -> FileTextResult. Explicit
 *   one-time approval and release, never resubmit on failure.
 * fileText.reconcile {id, version} -> FileTextResult. Check prior attempt only.
 * fileText.restore {...restore, confirmed: true} -> FileTextResult. Restore only
 *   after the owner inspects a one-time preview from the same local device.
 * fileText.share {selectionId, version, applicationId, confirmed: true}
 *   -> independent read grant on one explicitly selected version. Repeat
 *   selection and confirmation to share any changed version.
 * fileText.read {grantId, version} -> FileTextCopy. Only the designated reader.
 * After other changes refresh options manually, without replaying a mutation.
 */
export interface FileTextSelection {
  selectionId: string
  fileCode: string
  path: string
  version: string
  text: string
}
export interface FileTextCopy { version: string; text: string }
export interface FileTextGrant {
  grantId: string
  fileCode: string
  role: 'delegate' | 'submit' | 'read'
  mine: boolean
  accountId: string
  deviceId: string
  expiresAt: number
  /** Present for published read grants only. */
  version?: string
}
export interface FileTextOptions {
  /** A closed project exposes only its owner's local unresolved records. */
  closed?: true
  /** Only the owner's current workspace device can select, preview or share files. */
  canSelect: boolean
  applications: {
    applicationId: string; accountId: string; deviceId: string; right: 'write' | 'read'; expiresAt: number
  }[]
  grants: FileTextGrant[]
  submissions: { replyId: string; taskId: string; accountId: string; fileCode: string }[]
  pending: { id: string; version: string; path: string }[]
}
export interface FileTextReview {
  id: string
  path: string
  accountId: string
  deviceId: string
  taskId: string
  replyId: string
  baseText: string
  baseVersion: string
  text: string
  version: string
  evidence?: string
}
export interface FileTextResult {
  status: 'delivered' | 'pending' | 'aborted' | 'restored'
  deliveryId?: string
  restore?: {
    id: string
    version: string
    path: string
    operationId: string
    attemptId: string
    baseVersion: string
    token: string
  }
}
