import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import type { Conversation } from '../../src/shared/api.ts'
import type { FileTextOptions, FileTextSelection } from '../../src/shared/file-text.ts'
import type { Desk } from '../desk.ts'
import { errorText } from '../host.ts'
import { asOptions, asSelection, deliveryStatus, filePathError, fileScope, restorePreview, type Action, type Restore, type Run } from './index.ts'

export function useFilePanel(props: { chat: Conversation }, { state, me, command }: Pick<Desk, 'state' | 'me' | 'command'>) {
  const owner = computed(() => props.chat.ownerId === me)
  const scope = computed(() => fileScope(state.value, me, props.chat))
  const project = computed(() => state.value.projects.find(p => p.conversationId === props.chat.id))
  const visible = ref(false)
  const busy = ref(false)
  const error = ref('')
  const status = ref('')
  const options = shallowRef<FileTextOptions>()
  const remoteClosed = ref(false)
  const closed = computed(() => remoteClosed.value || project.value?.status === 'closed')
  const restore = shallowRef<Restore>()
  const confirmed = ref(false)
  const path = ref('')
  const invalid = computed(() => filePathError(path.value))
  const file = shallowRef<FileTextSelection>()
  const done: Partial<Record<Action, string>> = {
    request: '已登记本机，等待群主授权。', grant: '已授权指定设备办理委托。', delegate: '已委托指定设备提交候选。',
    revoke: '已撤销该授权。', submit: '候选已提交，等待群主验收。', share: '已向指定设备分享这一版。'
  }
  let generation = 0
  let settling = false
  let expiry = Infinity
  let timer: ReturnType<typeof setTimeout> | undefined
  function name(id: string) {
    return props.chat.members?.find(m => m.accountId === id && !m.asAgentId)?.username ?? id
  }
  function clear() {
    generation++
    clearTimeout(timer)
    expiry = Infinity
    settling = false
    busy.value = false
    error.value = status.value = path.value = ''
    options.value = file.value = undefined
    restore.value = undefined
    confirmed.value = false
  }
  function close() {
    visible.value = false
    clear()
  }
  watch(scope, () => { remoteClosed.value = false; close() }, { flush: 'sync' })
  watch(() => project.value?.control?.canCaptureWorkspace, (allowed, before) => {
    // The host unblocks new work when the previous receipt settles. Keep that
    // result visible. Closed projects never offer new work on this device.
    if (closed.value || (settling && before === false && allowed === true)) return
    close()
  }, { flush: 'sync' })
  onScopeDispose(close)
  function expire() {
    const wasRestore = !!restore.value
    clear()
    error.value = wasRestore ? '这次恢复确认已失效，请刷新后重新核对原操作。' : '登记或授权已到期，请刷新清单。'
  }
  function expireAt(time: number) {
    clearTimeout(timer)
    expiry = time
    if (expiry <= Date.now()) return expire()
    if (Number.isFinite(expiry)) timer = setTimeout(expire, expiry - Date.now())
  }

  // A click starts one command. A late response must never restore a closed or stale preview.
  const run: Run = async (action, input, display) => {
    if (!visible.value || !scope.value || busy.value || (action !== 'options' && !options.value)) return
    if (closed.value && (!owner.value || !['options', 'reconcile', 'restore'].includes(action))) return
    if (action === 'commit' && options.value?.pending.length) return
    if (restore.value && action !== 'restore') return
    const pending = options.value?.pending.find(p => p.id === input.id && p.version === input.version)
    if (action === 'reconcile' && (!owner.value || !pending)) return
    if (action === 'restore') {
      if (!owner.value || !restore.value || !confirmed.value) return
      input = { ...restore.value, confirmed: true }
      confirmed.value = false
    }
    const started = Date.now()
    if (started >= expiry) return expire()
    const current = generation
    busy.value = true
    settling = action === 'restore' || action === 'reconcile'
    try {
      const result = await command('fileText.' + action, { ...input, conversationId: props.chat.id, requestId: crypto.randomUUID() })
      if (current !== generation || !visible.value || !scope.value) return
      if (Date.now() >= expiry) return expire()
      if (action === 'reconcile' && pending) {
        const preview = restorePreview(result, pending)
        if (preview) {
          restore.value = preview
          confirmed.value = false
          expireAt(Math.min(expiry, started + 300_000))
          return
        }
      }
      if (display) display(result)
      else {
        clear()
        status.value = action === 'commit' || action === 'reconcile' || action === 'restore' ? deliveryStatus(result)
          : done[action] ?? '请刷新清单核对结果。'
      }
    } catch (e) {
      if (current !== generation) return
      clear()
      error.value = errorText(e) + (action === 'commit' || action === 'reconcile' || action === 'restore'
        ? ' 请刷新并核对原操作，避免重复写入。' : ' 请刷新清单核对。')
    } finally {
      if (current === generation) {
        busy.value = false
        settling = false
      }
    }
  }
  function refresh() {
    if (busy.value || !scope.value) return
    clear()
    visible.value = true
    return run('options', {}, result => {
      const data = asOptions(result, owner.value, me, state.value.session!.deviceId)
      if (data.closed) remoteClosed.value = true
      if (closed.value) {
        options.value = { closed: true, canSelect: false, pending: data.pending, applications: [], grants: [], submissions: [] }
        return
      }
      options.value = data
      expireAt(Math.min(...data.grants.map(g => g.expiresAt), ...data.applications.map(a => a.expiresAt)))
    })
  }
  function select() {
    if (!owner.value || !options.value?.canSelect || !path.value || invalid.value) return
    const relative = path.value.replaceAll('\\', '/')
    return run('select', { path: relative }, result => { file.value = asSelection(result, relative) })
  }
  return { owner, scope, visible, busy, error, status, options, closed, restore, confirmed, path, invalid, file, name, close, run, refresh, select }
}
