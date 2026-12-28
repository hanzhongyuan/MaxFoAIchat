import type { CloudCall } from '../cloud/index.ts'
import type { Input } from '../shared/api.ts'
import { choice, record, string } from './config.ts'
import { UserError } from './http.ts'

const purposes=['register','login','reset','bind'] as const
type Purpose=typeof purposes[number]
type Pending={email:string,challengeId:string,username?:string,expires:number}
const address=(value:unknown)=>string(value,320).trim()

/** Per-window challenge handles. Codes, tickets and account tokens never go
 * into account settings, the task journal, or the renderer's return values. */
export class AccountEmail {
  readonly #device:string
  readonly #call:CloudCall
  readonly #pending=new Map<Purpose,Pending>()
  #enabled=false
  #checked=0
  #checking?:Promise<void>
  constructor(call:CloudCall,deviceId:string) {
    this.#call=call
    this.#device=deviceId
  }

  clear() {
    this.#pending.clear()
    this.#checked=0
    this.#checking=undefined
  }
  observe(enabled:boolean) {
    this.#checking=undefined
    this.#checked=Date.now()
    this.#enabled=enabled
  }
  get cachedEnabled(){return this.#enabled}
  async enabled(publicView:boolean) {
    // An operator can enable SMTP while clients are running. Signed-in
    // clients discover it in the background without delaying their work.
    if(Date.now()-this.#checked>(publicView?30_000:90_000)) {
      const pending=this.#checking??=this.#call('auth.emailStatus',{}).then(result=>{
        if(this.#checking===pending)this.observe(record(result).enabled===true)
      }).catch(()=>{
        if(this.#checking===pending)this.observe(this.#enabled)
      })
      if(!publicView)return this.#enabled
      // Do not hold up the sign-in page for an entire network timeout.
      let timer:ReturnType<typeof setTimeout>|undefined
      try {await Promise.race([pending,new Promise<void>(resolve=>{timer=setTimeout(resolve,1_600)})])}
      finally {clearTimeout(timer)}
    }
    return this.#enabled
  }

  async request(input:Input,token?:string) {
    const purpose=choice(input.purpose,purposes)
    if((purpose==='bind')!==!!token)throw new UserError(purpose==='bind'?'请先在可信设备上登录':'请退出当前账号再继续')
    const email=address(input.email)
    const username=purpose==='register'?string(input.username,128).trim().normalize('NFC'):undefined
    const response=record(await this.#call('auth.emailRequest',{purpose,email,deviceId:this.#device,
      ...(username&&{username})},token))
    const challengeId=string(response.challengeId,192)
    const {retryAfterSeconds,expiresInSeconds}=response
    if(typeof retryAfterSeconds!=='number'||typeof expiresInSeconds!=='number'||
       !Number.isSafeInteger(retryAfterSeconds)||!Number.isSafeInteger(expiresInSeconds)||
       retryAfterSeconds<=0||expiresInSeconds<=0)throw new UserError('发信回执不完整，请稍后重试')
    this.#pending.set(purpose,{challengeId,email,username,expires:Date.now()+expiresInSeconds*1000})
    this.observe(true)
    return {retryAfterSeconds,expiresInSeconds}
  }

  async confirm(purpose:Purpose,input:Input,token?:string) {
    const pending=this.#pending.get(purpose)
    const email=address(input.email)
    const code=string(input.code,32).trim()
    if(!pending||pending.email!==email||pending.expires<=Date.now()||
      (purpose==='register'&&pending.username!==string(input.username,128).trim().normalize('NFC'))){
      throw new UserError('请先在当前窗口向这个邮箱发送验证码')
    }
    if(!/^\d{6}$/.test(code))throw new UserError('请输入邮件中的 6 位数字')
    const result=record(await this.#call('auth.emailConfirm',{deviceId:this.#device,challengeId:pending.challengeId,
      purpose,email,code},token))
    this.#pending.delete(purpose)
    const username=string(result.username,256)
    if(pending.username&&pending.username!==username)throw new UserError('账号已变化，请重新验证邮箱')
    return {emailTicket:string(result.emailTicket,256),username}
  }
}
