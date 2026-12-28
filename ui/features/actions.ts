import { onBeforeUnmount, ref } from 'vue'
import type { AppState, Command, Input, Settings } from '../../src/shared/api.ts'

export interface FeatureProps { state: AppState, command: Command }
export interface OptionProps extends FeatureProps { settings: Settings }

export function personalAccess({ online, session, canAskOffline }: AppState) {
  return online || (!!session && !session.locked && canAskOffline === true)
}

/** Kept inside the active view, which is keyed by account and device. */
export function useAction(props: FeatureProps) {
  const busy = ref(false)
  const error = ref('')
  const success = ref('')
  let disposed = false
  let timer: number | undefined
  onBeforeUnmount(() => {
    disposed = true
    window.clearTimeout(timer)
  })

  function notify(text: string) {
    success.value = text
    window.clearTimeout(timer)
    timer = window.setTimeout(() => { success.value = '' }, 3600)
  }

  async function run(action: string, input: Input, done: (result: unknown) => void) {
    if (disposed || busy.value) return
    busy.value = true
    error.value = ''
    success.value = ''
    try {
      const result = await props.command(action, input)
      if (!disposed) done(result)
    } catch (e) {
      if (!disposed) error.value = e instanceof Error ? e.message : '操作没有完成，请重试'
    } finally {
      busy.value = false
    }
  }
  return { busy, error, success, run, notify }
}

/** Old renderer drafts must not overwrite a simultaneous settings change. */
export function snapshot(value: unknown) {
  return JSON.stringify(value)
}
