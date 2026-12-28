import type { AppState, Conversation, ProjectView, TaskView } from '../../src/shared/api.ts'
import { isProject } from '../view.ts'

type DeliveryGrant = NonNullable<ProjectView['deliveryGrant']>
export function currentGrant(project: ProjectView) {
  const grant = project.deliveryGrant
  if (grant?.id && grant.operation==='create' && (grant.type==='md' || grant.type==='txt') &&
    typeof grant.directory==='string' && grant.directory && !directoryError(grant.directory) &&
    typeof grant.available==='boolean') return grant
}

export function verifiedDelivery(result: unknown, task: TaskView | undefined, version: string | undefined, grant: DeliveryGrant) {
  if (!result || typeof result!=='object' || task?.status!=='delivered' || !task.path || !version || task.version!==version) return false
  const receipt = result as Record<string,unknown>
  const prefix = grant.directory==='.' ? '' : grant.directory+'/'
  const file = task.path.slice(prefix.length)
  return receipt.taskId===task.id && receipt.version===version && receipt.path===task.path && receipt.backup==='local' &&
    typeof receipt.deliveryId==='string' && !!receipt.deliveryId && task.path.startsWith(prefix) &&
    !file.includes('/') && !file.includes('\\') && file.endsWith('.'+grant.type)
}

/** A delivered task alone is not evidence of a file in the workspace. */
export function verifiedExport(result: unknown, task: TaskView | undefined, version: string | undefined, filename: string | undefined) {
  if (!result || typeof result!=='object' || !version || !filename || task?.status!=='delivered' ||
    task.path!==filename || task.version!==version) return false
  const receipt=result as Record<string,unknown>
  return receipt.taskId===task.id && receipt.version===version && receipt.path===filename &&
    typeof receipt.deliveryId==='string' && !!receipt.deliveryId
}

/** A form is tied to the current owner, device and group. The host verifies the physical directory. */
export function deliveryWorkspace(state: AppState, me: string, chat: Conversation, project: ProjectView) {
  const { session, activeId, online, settings } = state
  const { control } = project
  if (!online || !session || session.locked || session.accountId!==me || !settings?.workspace ||
    !isProject(chat) || chat.ownerId!==me || chat.asAgentId || chat.id!==activeId || chat.id!==project.conversationId ||
    project.status!=='active' || !control?.canRun || control.holderId!==session.deviceId ||
    !control.canCaptureWorkspace || control.paused || control.pending || control.transfer ||
    (project.deliveryGrant && !currentGrant(project))) return
  return settings.workspace
}

export function directoryError(input: string) {
  if (!input || input==='.') return ''
  if (input.length>1024 || input.split(/[\\/]/).some(part=>!part || part.length>255 || /[ .]$/.test(part) ||
    /[<>:"|?*\u0000-\u001f\u007f]|^\.maxfo-|\.(lnk|url|scf)$/i.test(part))) {
    return '请填写工作区内已有的子目录，不能使用绝对路径、上级目录或快捷方式。'
  }
  return ''
}

export function chosenDirectory(workspace: string, selected: string) {
  const root = workspace.replaceAll('\\','/')
  const folder = selected.replaceAll('\\','/')
  if (folder===root) return ''
  const directory = folder.slice(root.length+1)
  if (!folder.startsWith(root+'/') || !directory || directoryError(directory)) {
    throw new Error('请选择本机正式成果目录或其中已有的子目录。')
  }
  return directory
}

export function displayDirectory(workspace: string, directory: string) {
  if (!directory || directory==='.') return workspace
  const separator = workspace.includes('\\') ? '\\' : '/'
  return workspace+separator+directory.split(/[\\/]/).join(separator)
}
