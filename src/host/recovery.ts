import type { CloudCall, Input } from '../cloud/server/protocol.ts'
import { UserError } from './http.ts'

interface Request {
  username: string
  requestId: string
  requestToken: string
  expiresAt: number
  temporaryPassword?: string
}

// The host supplies one stable call closure per window. The cloud recovery
// token and temporary password never enter the renderer or account database.
const windows = new WeakMap<CloudCall, { request?: Request; busy: boolean }>()
const permits = new WeakMap<CloudCall, {username:string; proof:string; expiresAt:number}>()
export function identityProof(call: CloudCall, username: string): string | undefined {
  const permit = permits.get(call)
  if (!permit || permit.expiresAt <= Date.now() || permit.username !== username.normalize('NFC')) return
  return permit.proof
}

export function clearRecovery(call: CloudCall, username?:string): void {
  windows.delete(call)
  if (!username || !identityProof(call, username)) permits.delete(call)
}

const messages: Record<string, string> = {
  AUTH_INVALID_INPUT: '请检查输入内容。',
  AUTH_INVALID_USERNAME: '请填写注册时使用的准确用户名。',
  AUTH_INVALID_PASSWORD: '密码需为 8 至 1024 个字符，不能全为空白。',
  AUTH_RATE_LIMITED: '尝试次数过多，请稍后再试。',
  AUTH_RECOVERY_DENIED: '核验未通过，请确认申请号或恢复码仍有效。',
  AUTH_ADMIN_FORBIDDEN: '此操作只允许系统管理员执行。',
  AUTH_ADMIN_UNAVAILABLE: '协作服务尚未配置系统管理员。请联系部署者，账号恢复码未使用。',
  AUTH_DEVICE_FORBIDDEN: '请在已认可设备上操作。',
  AUTH_RESET_INVALID: '申请已失效或尚未获批准，请检查办理进度。',
  AUTH_RESET_CONFLICT: '申请状态已变化，请刷新后重试。',
  AUTH_SESSION_INVALID: '会话已失效，请重新登录。',
  AUTH_SESSION_EXPIRED: '会话已过期，请重新登录。',
  AUTH_DEVICE_REVOKED: '此设备已被撤销。',
}

function field(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new UserError('请填写完整信息。')
  return value
}

const operators = new Map([
  ['recovery.confirm', 'auth.confirmReset'],
  ['recovery.pending', 'auth.pendingResets'],
  ['recovery.approve', 'auth.approveReset'],
  ['recovery.reissue', 'auth.reissueReset'],
])

export async function recovery(call: CloudCall, action: string, input: Input, token?: string): Promise<unknown> {
  const window = windows.get(call) ?? { busy: false }
  if (window.busy) throw new UserError('正在办理上一次申请，请稍候。')
  windows.set(call, window)
  window.busy = true
  async function send(method: string, data: Input) {
    const result = await call(method, data, token)
    if (windows.get(call) !== window) throw new UserError('窗口已切换，请重新办理。')
    return result as Input
  }
  try {
    if (action === 'recovery.activity') {
      if (!token) throw new UserError('请在已登录的设备上办理。')
      const result = await send('auth.notices', {})
      const list = Array.isArray(result.notices) ? result.notices as Input[] : []
      return {
        accountId: field(result.accountId),
        notices: list.sort((a, b) => Number(b.at) - Number(a.at)).slice(0, 20)
          .map(item => ({ id: item.id, event: item.event, at: item.at })),
      }
    }
    if (action === 'recovery.canRebuild') {
      if (!token) throw new UserError('请先登录。')
      const me = await send('auth.me', {})
      return { available: me.trusted === true || !!identityProof(call, field(me.username)) }
    }
    const operation = operators.get(action)
    if (operation) {
      if (!token) throw new UserError('请在已登录的设备上办理。')
      return await send(operation, action === 'recovery.pending' ? {} : { requestId: field(input.requestId) })
    }
    if (token) throw new UserError('请从登录界面找回密码。')
    if (action === 'recovery.request') {
      const username = field(input.username).normalize('NFC')
      const result = await send('auth.requestReset', {
        username,
        ...(input.recoveryCode !== undefined && { recoveryCode: field(input.recoveryCode).trim() }),
      })
      const requestId = field(result.requestId)
      const expiresAt = Number(result.expiresAt)
      window.request = { username, requestId, expiresAt, requestToken: field(result.requestToken) }
      return { requestId, expiresAt, verified: !!result.verified, approved: false }
    }
    if (action === 'recovery.forget') {
      if (window.request?.requestId === input.requestId) clearRecovery(call)
      return { ok: true }
    }
    const current = window.request
    if (!current || current.requestId !== input.requestId) {
      throw new UserError('请使用发起申请的窗口继续。')
    }
    const proof = { requestId: current.requestId, requestToken: current.requestToken }
    if (action === 'recovery.status') {
      const result = await send('auth.resetStatus', proof)
      if (!result.claimed) delete current.temporaryPassword
      return {
        requestId: current.requestId, verified: !!result.verified, approved: !!result.approved,
        expiresAt: result.expiresAt, redeemBy: result.redeemBy,
        needsReissue: !!result.claimed && !current.temporaryPassword,
      }
    }
    if (action === 'recovery.reset') {
      const newPassword = field(input.newPassword)
      const status = await send('auth.resetStatus', proof)
      if (!status.claimed) delete current.temporaryPassword
      if (status.claimed && !current.temporaryPassword) throw new UserError('签发回执丢失，请联系管理员重新签发。')
      if (!current.temporaryPassword) {
        const claim = await send('auth.claimReset', proof)
        current.temporaryPassword = field(claim.temporaryPassword)
      }
      const completed = await send('auth.resetPassword', {
        ...proof, temporaryPassword: current.temporaryPassword, newPassword,
      })
      clearRecovery(call)
      if (typeof completed.identityResetProof === 'string') permits.set(call, {
        username: current.username, proof: completed.identityResetProof, expiresAt: Date.now() + 15 * 60_000,
      })
      return { code: field(completed.recoveryCode) }
    }
    throw new UserError('不支持的找回操作。')
  } catch (error) {
    if (error instanceof UserError) throw error
    const reason = error instanceof Error && Object.hasOwn(messages, error.message) ? messages[error.message] : undefined
    throw new UserError(reason || '暂时无法办理，请检查连接后重试。')
  } finally {
    window.busy = false
  }
}
