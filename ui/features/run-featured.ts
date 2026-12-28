import type { Command, Input } from '../../src/shared/api.ts'
import { HostError } from '../host.ts'

interface Receipt<T> { status:'running'|'done'|'failed', value?:T, error?:string }

/** Poll the receipt, never repeat a possibly billable operation after a lost response. */
export async function runFeatured<T>(command:Command, action:'featured.web'|'featured.adapt', input:Input,
  signal:AbortSignal):Promise<T> {
  signal.throwIfAborted()
  const requestId = crypto.randomUUID()
  const cancel = () => { void command('featured.cancel',{requestId}).catch(()=>{}) }
  signal.addEventListener('abort',cancel,{once:true})
  try {
    let receipt:Receipt<T> | undefined
    try { receipt = await command(action,{...input,requestId}) as Receipt<T> }
    catch (error) { if (!(error instanceof HostError)) throw error }
    const deadline = Date.now()+210_000
    for (let failures=0;;) {
      signal.throwIfAborted()
      if (receipt?.status === 'done') return receipt.value as T
      if (receipt?.status === 'failed') throw new Error(receipt.error || '操作未完成')
      if (Date.now() >= deadline) { cancel(); throw new Error('等待时间过长，已请求停止，请核对本次用量') }
      await new Promise(resolve=>window.setTimeout(resolve, failures ? 1000 * 2 ** (failures-1) : 1000))
      signal.throwIfAborted()
      try {
        receipt = await command('featured.status',{requestId}) as Receipt<T>
        failures = 0
      } catch (error) {
        if (!(error instanceof HostError) || ++failures>3) throw error
      }
    }
  } finally { signal.removeEventListener('abort',cancel) }
}
