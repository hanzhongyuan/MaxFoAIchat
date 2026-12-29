import { join } from 'node:path'
import { SyncClient } from '../app/sync/index.ts'
import type { Cloud, CloudCall, CloudClient } from '../cloud/index.ts'
import { SqliteStore } from '../kernel/store/index.ts'
import type { AppState,HostResponse,Input } from '../shared/api.ts'
import { directoryActions, localEdits, localLookups } from '../shared/interactive-actions.ts'
import { id,list,initialState,settings,string,type Installation } from './config.ts'
import { hasModelBinding } from './model-connection.ts'
import { configureModel } from './model-setup.ts'
import { codexModelList } from './codex-model-list.ts'
import { HarnessDesk } from './harness-local.ts'
import { UserError,type WindowSession } from './http.ts'
import { clearRecovery,identityProof,recovery } from './recovery.ts'
import { AccountEmail } from './email.ts'
import { Desk,networkError } from './desk.ts'
import { identity } from './identity.ts'

const descriptions:Record<string,string>={
  AUTH_USERNAME_TAKEN:'该账号已注册，请直接登录或换个用户名',
  AUTH_ACCOUNT_EXISTS:'该账号已注册，请直接登录或换个用户名',
  AUTH_INVALID_USERNAME:'用户名请用 1 至 64 个文字、数字、下划线、短横线或点，以文字或数字开头',
  AUTH_LOGIN_FAILED:'用户名或密码不正确',
  AUTH_EMAIL_REQUIRED:'请使用邮箱验证码完成验证。新设备请选择「邮箱登录」',
  AUTH_EMAIL_INVALID:'请填写有效的邮箱地址',
  AUTH_EMAIL_CODE_INVALID:'邮箱验证码不正确或已失效，请核对后重试',
  AUTH_EMAIL_UNAVAILABLE:'发信服务暂不可用，请稍后重试或联系管理员',
  AUTH_EMAIL_TAKEN:'该邮箱已绑定其他账号，请改用邮箱登录',
  AUTH_EMAIL_BOUND:'这个账号已经绑定邮箱',
  AUTH_INVALID_PASSWORD:'密码须为 8 至 1024 个字符，不能全为空白',
  AUTH_INVALID_INPUT:'请检查用户名、密码和验证信息',
  AUTH_RATE_LIMITED:'操作过于频繁，请稍后再试',
  AUTH_SESSION_EXPIRED:'登录已过期，请重新登录',
  AUTH_SESSION_INVALID:'当前登录已失效，请重新登录',
  AUTH_DEVICE_REVOKED:'当前设备已被撤销，请通过受信设备核实',
  AUTH_DEVICE_FORBIDDEN:'请核对设备资格和核验码',
  SYNC_HISTORY_LOCKED:'请先用历史恢复密钥解锁此设备',
  SYNC_CANNOT_DECRYPT:'无法解密，请检查恢复密钥或资料版本',
  SYNC_IDENTITY_CONFIRMATION_REQUIRED:'对方身份发生变化，请通过独立渠道核实后再继续',
  CHAT_IDENTITY_STALE:'身份已变化，请在设置中核对身份指纹，再授权此会话。群聊由群主恢复。',
  CHAT_IDENTITY_UNVERIFIED:'请先核对会话成员的身份指纹。',
  SYNC_IDENTITY_MISMATCH:'身份指纹不匹配，请通过其他渠道核实后再继续。',
  SYNC_KEY_UNAVAILABLE:'这段会话的历史密钥不可用，请先恢复历史记录。',
  SYNC_RECEIPT_PENDING:'这条消息还在核对回执，请勿重复发送',
  SYNC_NOT_EDITABLE:'这条消息已无法编辑，请重新核对待发箱',
  SYNC_DRAFT_REPLACED:'待发消息已修改，请重新核对新版本',
  SYNC_CLIENT_ID_CONFLICT:'原消息已存在且内容不同，请核实后再发',
  SYNC_OFFLINE_GRANT_EXPIRED:'个人离线问答授权已到期，请重新连接账号服务',
  CHAT_ACCOUNT_NOT_FOUND:'未找到这个账号，请核对完整用户名',
  CHAT_INVALID_INPUT:'请核对会话类型、成员和内容',
  CHAT_FORBIDDEN:'当前成员关系或授权不允许这项操作',
  CHAT_HISTORY_REQUIRED:'请确认允许分享该群保留的记忆与历次修订',
  CHAT_DUPLICATE_MEMBER:'该成员已在群内',
  CHAT_GRANT_STALE:'该授权已过期或被替换，请重新核对',
  CHAT_REVISION_STALE:'群成员发生变化，请刷新并重新确认',
  CHAT_APPROVAL_REQUIRED:'邀请、资料、合作、群记忆和付款授权尚未齐备',
  CLOUD_RESULT_UNKNOWN:'暂时无法确认服务是否受理，已保留进度，请先核对回执',
  CLOUD_UNAVAILABLE:'暂时连不上协作服务',
  CLOUD_BUSY:'协作服务正忙，请稍后再试',
  CLOUD_TIMEOUT:'连接协作服务超时，请先核对处理结果',
  FILES_DIRECTORY_CHANGED:'工作目录已变化，请先核对原文件和所在设备',
  FILES_FORBIDDEN:'文件授权不可用，请核对原消息和当前成员资格',
  FILES_SOURCE_MISSING:'请补回所选版本，或重新选择附件',
  FILES_AUDIENCE_STALE:'群成员已变化，请核对后重新选发',
  FILES_INTEGRITY:'文件内容与原版本不符',
  FILES_MISSING_CHUNK:'文件尚未传完整',
}

export function publicError(error:unknown):UserError {
  if(error instanceof UserError)return error
  const code=error instanceof Error?error.message:''
  if(Object.hasOwn(descriptions,code))return new UserError(descriptions[code])
  if(/^[\p{Script=Han}][\p{Script=Han}\p{N} ，。、《》“”！？（）【】、：…]+$/u.test(code)&&code.length<160)return new UserError(code)
  if(/^(?:APP|AUTH|CHAT|SYNC|FILES|CLOUD|CONTROL|WORKSPACE)_[A-Z_0-9]{1,60}$/.test(code))return new UserError('操作没有完成，请核对当前状态（'+code+'）')
  if(process.env.MAXFO_DIAGNOSTICS==='1'&&error instanceof Error){
    // Only frames, never untrusted message bodies or provider errors.
    const frames=error.stack?.split('\n').filter(line=>/^    at /.test(line)).slice(0,5).map(line=>line.replaceAll(process.cwd(),'…'))
    console.error('Host operation failed',frames)
  }
  return new UserError('操作未完成，请检查当前版本、输入和授权')
}

export type Connection=Cloud|CloudClient

type LocalEntry=(client:SyncClient)=>Promise<void>
const accountAction=(action:string)=>['register','login','logout','changePassword','unlock',
  'history.export','history.rotate','server.reconnect'].includes(action)||
  /^(?:auth|email|identity|device|recovery)\./.test(action)

interface DeviceData {deviceId:string,trusted:boolean,current:boolean,revokedAt?:number,challengePublicKey?:string}
export class Session implements WindowSession {
  readonly #installation:Installation
  readonly #call:CloudCall
  readonly #emailFlow:AccountEmail
  #email?:string
  readonly #client:SyncClient
  readonly #network:Connection
  readonly #personal?:LocalEntry
  #opening?:Promise<void>
  #validUntil=0
  #auth=false
  #closed=false
  #desk?:Desk
  #release?:()=>void
  #watchVersion=0
  #realtimeDisconnected=false
  #reconnecting?:Promise<HostResponse>
  #resuming?:Promise<void>
  #tail:Promise<unknown>=Promise.resolve()
  #reading?:Promise<HostResponse>
  #isAdmin=false
  #devices:AppState['devices']=[]
  #nextDeviceSync=0
  #retryStartAt=0
  #lastUnlockCheck=0
  #invalid=false
  #needsModel=false
  #accountChanges=0

  constructor(config:Installation,cloud:Connection,personal?:LocalEntry){
    if(personal&&(config.mode!=='embedded'||'watch' in cloud))throw new Error('单机版只允许使用本机内置服务')
    this.#personal=personal
    this.#installation=config
    this.#network=cloud
    this.#call=(action,input,token)=>cloud.call(action,input,token)
    this.#emailFlow=new AccountEmail(this.#call,config.deviceId)
    this.#client=new SyncClient({
      call:this.#call,masterKey:config.master,deviceId:config.deviceId,
      openStore:key=>SqliteStore.forAccount(join(config.home,'accounts'),key),
      onExpired:()=>this.#expire(),
    })
  }

  // A newly opened window can request the directory and state concurrently.
  // Join one local sign-in before either request enters the normal queues.
  #openPersonal(enter:LocalEntry){
    if(this.#opening)return this.#opening
    this.#opening=this.#tail.then(async()=>{
      if(this.#closed)throw new UserError('窗口已关闭')
      if(this.#invalid||this.#auth)await this.#signOut()
      try{
        await enter(this.#client)
        await this.#start()
        if(!this.#desk||this.#closed||this.#invalid)throw new Error('STANDALONE_NOT_READY')
        this.#validUntil=this.#client.session.expiresAt
      }catch{
        await this.#signOut()
        throw new UserError('无法打开本机工作台，请核对原设备密钥和数据目录。原有资料已保留。')
      }
    }).finally(()=>{this.#opening=undefined})
    this.#tail=this.#opening.catch(()=>{})
    return this.#opening
  }

  call(action:string,input:Input,signal?:AbortSignal):Promise<HostResponse>{
    if(this.#closed)return Promise.reject(new UserError('窗口已关闭'))
    if(this.#personal){
      if(accountAction(action))return Promise.reject(new UserError('单机版不支持账号操作'))
      if(this.#opening||!this.#auth||this.#invalid||Date.now()>=this.#validUntil)
        return this.#openPersonal(this.#personal).then(()=>this.call(action,input,signal))
    }
    if(action==='server.reconnect')return this.#reconnect()
    if(action==='codex.models'&&!this.#personal)
      return Promise.reject(new UserError('仅单机版可查看本机 Codex 模型建议'))
    // A renderer may already have an outstanding poll, send or model request.
    // Local reads bypass the business command queue. An older page may
    // join a background transfer, so recheck the window on completion.
    const directory=input.interactive===true&&directoryActions.has(action)
    const quick=input.interactive===true&&(localLookups.has(action)||localEdits.has(action))
    const taskFlow=['task.flow','task.flow.detail','task.flow.context','task.flow.index'].includes(action)
    const harness=action.startsWith('harness.')
    const local=harness||taskFlow||action==='codex.models'||input.localOnly===true&&['open','draft','read','history.page','directory.view'].includes(action)||
      ['agent.capabilities','system.list','system.history','system.detail','system.version','system.feedback.status','system.feedback.set'].includes(action)
    const submit=action==='send'&&input.background===true
    if(local||submit||directory||quick||action==='send.wait'){
      try{
        const desk=this.#desk
        if(this.#invalid||this.#accountChanges||!this.#auth||!desk||this.#needsModel||this.#client.session.locked)
          throw new UserError('请在登录后打开当前会话')
        if(action==='codex.models')return codexModelList().then(result=>this.#snapshot(desk,result,true))
        if(harness){
          const parts=this.#installation.harness??=new HarnessDesk(this.#installation.home)
          return parts.command(action,input).then(result=>this.#snapshot(desk,result,true))
            .catch(error=>{throw publicError(error)})
        }
        if(taskFlow){
          // A task inspector never changes the active conversation or needs its snapshot.
          const {interactive:_,localOnly:_local,resultOnly:_result,...payload}=input
          return Promise.resolve(desk.localView(action,payload))
            .then(result=>this.#snapshot(desk,result,true)).catch(error=>{throw publicError(error)})
        }
        if(action==='directory.view')return Promise.resolve(this.#snapshot(desk))
        if(directory||quick){
          const {interactive:_,...payload}=input
          const readOnly=quick&&localLookups.has(action)
          const job=directory?desk.changeDirectory(action,payload):desk.localAction(action,payload)
          if(!readOnly)this.#reading=undefined
          return job.then(result=>{
            if(!readOnly&&this.#desk===desk)this.#reading=undefined
            return this.#snapshot(desk,result,readOnly)
          }).catch(error=>{throw publicError(error)})
        }
        if(action==='send.wait'){
          const ids=list(input.ids)
          return Promise.resolve(desk.waitForSends(ids,signal)).then(()=>{
            if(signal?.aborted)throw new UserError('已结束等待本机回执')
            if(this.#desk===desk)this.#reading=undefined
            return this.#snapshot(desk)
          }).catch(error=>{throw publicError(error)})
        }
        const result=submit?desk.submit(input):desk.localView(action,input)
        const resultOnly=input.resultOnly===true&&['agent.capabilities','draft','read','history.page'].includes(action)
        if(action==='history.page'&&result instanceof Promise){
          return result.then(page=>this.#snapshot(desk,page,resultOnly)).catch(error=>{throw publicError(error)})
        }
        // A poll can already have projected the previous room while waiting
        // for the optional device list. Don't share it with the next refresh.
        if(submit||action==='open'||action==='draft'||action==='read')this.#reading=undefined
        return Promise.resolve(this.#snapshot(desk,result,resultOnly))
      }catch(error){return Promise.reject(publicError(error))}
    }
    // Consecutive UI polls may overlap when a cloud response outlives a local
    // deadline. Never reuse a projection across a command or an account change.
    if(action==='state'&&this.#reading&&!this.#invalid)return this.#reading
    this.#reading=undefined
    const transition=['register','login','email.login','logout','changePassword','identity.rebuild','unlock','model.configure'].includes(action)
    if(transition)this.#accountChanges++
    if(action==='logout'){
      this.#stopWatch()
      this.#desk?.interrupt()
    }
    // Commands in one window observe a single account transition. Workers never own this queue.
    const run=this.#tail.then(async()=>{
      if(this.#closed)throw new UserError('窗口已关闭')
      if(this.#invalid)await this.#signOut()
      try {
        const result=await this.#dispatch(action,input)
        const data=await this.#state()
        if(this.#invalid)throw new Error('AUTH_SESSION_INVALID')
        return {data,...(result!==undefined&&{result})}
      }catch(e){
        if(this.#invalid)await this.#signOut()
        throw publicError(e)
      }
    })
    if(action==='state')this.#reading=run
    const done=()=>{
      if(transition)this.#accountChanges--
      if(this.#reading===run)this.#reading=undefined
    }
    this.#tail=run.then(done,done)
    return run
  }

  #snapshot(desk:Desk,result?:unknown,resultOnly=false):HostResponse{
    if(this.#closed||this.#invalid||this.#accountChanges||!this.#auth||this.#desk!==desk||this.#needsModel||this.#client.session.locked)
      throw new UserError('会话已切换')
    const {accountId,username,locked,deviceId,trusted}=this.#client.session
    const data=initialState(this.#installation.mode,!!this.#personal)
    // The renderer discards these acknowledgements. Do not project hundreds
    // of messages, every project and the model catalogue a second time.
    if(resultOnly)return {data,result}
    data.session={accountId,username,locked,deviceId,admin:this.#isAdmin,...(trusted&&this.#email&&{email:this.#email})}
    if(this.#installation.mode==='remote'&&this.#emailFlow.cachedEnabled)data.emailEnabled=true
    data.devices=this.#devices
    desk.projectLocal(data)
    if(this.#realtimeDisconnected)data.realtimeDisconnected=true
    return {data,...(result!==undefined&&{result})}
  }

  #stopWatch(){
    this.#watchVersion++
    this.#release?.()
    this.#release=undefined
  }

  #watch(desk:Desk){
    this.#stopWatch()
    const version=this.#watchVersion
    const {accountId,token}=this.#client.session
    const current=()=>this.#watchVersion===version&&this.#desk===desk&&!this.#invalid&&!this.#closed
    const changed=()=>{
      if(!current())return
      this.#realtimeDisconnected=false
      desk.invalidate()
    }
    const release='watch' in this.#network
      ?this.#network.watch(token,changed,()=>{if(current())this.#expire()},
        ()=>{if(current())this.#realtimeDisconnected=true})
      :this.#network.subscribe(ids=>{if(ids.includes(accountId))changed()})
    if(current())this.#release=release
    else release()
  }

  // A login receipt already exists. Both polling and a manual retry can join
  // this initial directory read without opening another desk or logging in again.
  #resumeStart(){
    return this.#resuming??=this.#start().catch(async error=>{
      await this.#signOut()
      throw error
    }).finally(()=>{this.#resuming=undefined})
  }

  #reconnect():Promise<HostResponse>{
    try{
      if(this.#installation.mode!=='remote'||!this.#auth||this.#invalid||this.#accountChanges||
        this.#needsModel||this.#client.session.locked)throw new UserError('请登录并解锁远程账号后重连')
      if(this.#reconnecting)return this.#reconnecting
      const desk=this.#desk
      const starting=!!this.#retryStartAt||!!this.#resuming
      this.#reading=undefined
      const run=(async()=>{
        if(starting){
          await this.#resumeStart()
          if(this.#closed||this.#accountChanges||this.#invalid||!this.#auth)throw new UserError('会话已切换')
          const data=this.#desk?this.#snapshot(this.#desk).data:await this.#state()
          return {data,result:data.online}
        }
        if(!desk)throw new UserError('请等待当前账号就绪')
        this.#watch(desk)
        const online=await desk.reconnect()
        return this.#snapshot(desk,online)
      })().catch(error=>{throw publicError(error)})
      this.#reconnecting=run
      const done=()=>{if(this.#reconnecting===run)this.#reconnecting=undefined}
      void run.then(done,done)
      // Skip a blocked poll. Only a cold start creates account resources, so
      // serialize later commands with it. A live desk owns its own refresh.
      if(starting)this.#tail=Promise.allSettled([this.#tail,run])
      return run
    }catch(error){return Promise.reject(publicError(error))}
  }

  #expire(){
    if(this.#invalid)return
    this.#invalid=true
    this.#stopWatch()
    this.#desk?.interrupt()
  }

  async #start(){
    const s=this.#client.session
    const version=this.#watchVersion
    this.#auth=true
    this.#retryStartAt=0
    let initial
    try{
      const auth=await this.#client.call<{admin?:boolean,emailEnabled?:boolean,email?:string}>('auth.me')
      if(this.#closed||version!==this.#watchVersion)return
      this.#isAdmin=auth.admin===true
      this.#emailFlow.observe(auth.emailEnabled===true)
      this.#email=!s.locked&&typeof auth.email==='string'?auth.email:undefined
      if(s.locked)return
      if(this.#installation.requireModelSetup){
        const model=settings(this.#client.store,this.#installation,s.accountId).model
        this.#needsModel=!hasModelBinding(this.#client.store,this.#installation,s.accountId,model)
        if(this.#needsModel)return
      }
      // Normal refresh may reconcile or publish offline history. Leave it to
      // the running desk once the authenticated directory has been obtained.
      initial=await this.#client.refresh({directoryOnly:true})
      if(this.#personal){
        // refresh has verified this device with the embedded service. Both
        // local snapshots and full views need that same proof of admission.
        const current=this.#client.session
        if(current.locked||!current.trusted||current.deviceId!==this.#installation.deviceId||
           current.accountId!==s.accountId)throw new Error('SYNC_ACCOUNT_MISMATCH')
        this.#devices=[{id:current.deviceId,name:'本机',trusted:current.trusted,current:true,revoked:false,canVerify:false}]
      }
    }catch(error){
      // Registration or login was already acknowledged. Keep its receipt,
      // including one-time recovery material. No desk runs before first sync.
      if(!networkError(error))throw error
      this.#isAdmin=false
      this.#retryStartAt=Date.now()+5_000
      return
    }
    if(this.#closed||version!==this.#watchVersion)return
    const desk=new Desk(this.#client,this.#installation)
    this.#desk=desk
    this.#watch(desk)
    await desk.start(initial)
  }

  async #dispatch(action:string,input:Input):Promise<unknown>{
    const client=this.#client
    if(action==='state')return
    if(action==='logout'){await this.#signOut();return}
    if(this.#retryStartAt)throw new UserError('账号已登录，正在等待连接恢复后同步')
    if(action==='model.codexStatus'&&this.#auth&&!client.session.locked) {
      const {codexStatus}=await import('./local-codex.ts')
      return codexStatus()
    }
    if(this.#auth&&this.#needsModel){
      if(action!=='model.configure')throw new UserError('请先保存模型配置')
      const account=client.session.accountId
      await configureModel(client.store,this.#installation,account,input,()=>!this.#closed&&!this.#invalid)
      this.#needsModel=false
      try {await this.#start()}
      catch(error){await this.#signOut();throw error}
      return
    }
    if(action.startsWith('recovery.')&&action!=='recovery.create')return recovery(this.#call,action,input,this.#auth?client.session.token:undefined)
    if(action==='email.request'){
      if(this.#auth&&client.session.locked)throw new UserError('请在已认可的设备上绑定邮箱')
      return this.#emailFlow.request(input,this.#auth?client.session.token:undefined)
    }
    if(action==='email.reset'){
      if(this.#auth)throw new UserError('请先退出正在使用的账号')
      const newPassword=string(input.newPassword,2048)
      if([...newPassword].length<8||[...newPassword].length>1024)throw new Error('AUTH_INVALID_PASSWORD')
      const {emailTicket}=await this.#emailFlow.confirm('reset',input)
      await this.#call('auth.resetByEmail',{deviceId:this.#installation.deviceId,emailTicket,newPassword})
      clearRecovery(this.#call)
      this.#emailFlow.clear()
      return {ok:true}
    }
    if(action==='email.bind'){
      if(!this.#auth||client.session.locked||!client.session.trusted)throw new UserError('请先在已认可的设备上登录')
      const password=string(input.password,2048)
      const {emailTicket}=await this.#emailFlow.confirm('bind',input,client.session.token)
      const result=await client.call<{email:string}>('auth.bindEmail',{deviceId:client.session.deviceId,password,emailTicket})
        .catch(error=>{
          if(error instanceof Error&&error.message==='AUTH_LOGIN_FAILED'){
            throw new UserError('当前密码不正确，请核对密码并在倒计时结束后重新获取验证码')
          }
          throw error
        })
      this.#email=string(result.email,320)
      clearRecovery(this.#call)
      return {ok:true}
    }
    if(action==='register'||action==='login'||action==='email.login'){
      if(this.#auth)throw new UserError('请先退出正在使用的账号')
      const byEmail=action==='email.login'
      const password=byEmail?'':string(input.password,2048)
      if(action==='register'&&([...password].length<8||[...password].length>1024))throw new Error('AUTH_INVALID_PASSWORD')
      const proof=byEmail?await this.#emailFlow.confirm('login',input):
        action==='register'&&(input.email!==undefined||input.code!==undefined)?await this.#emailFlow.confirm('register',input):undefined
      const username=proof?.username??string(input.username,128).trim()
      clearRecovery(this.#call,action==='login'?username:undefined)
      const login=action==='register'?await client.register(username,password,proof?.emailTicket):
        proof?await client.loginByEmail(username,proof.emailTicket):await client.login(username,password)
      this.#emailFlow.clear()
      try {await this.#start()}
      catch(e) {await this.#signOut();throw e}
      if(proof)return {ok:true}
      return {recoveryKey:login.recoveryKey,code:login.recoveryCode}
    }
    if(!this.#auth)throw new UserError('请先登录')
    if(action==='unlock'){
      if(client.session.locked){
        await client.unlockHistory(string(input.recoveryKey,2048).trim())
        await this.#start()
      }
      return
    }
    if(action==='device.challenge')return {challenge:client.session.challenge}
    if(action==='identity.rebuild'){
      if(input.confirmed!==true)throw new UserError('请先确认无法恢复旧资料并重建身份')
      const password=string(input.password,2048)
      const proof=identityProof(this.#call,client.session.username)
      this.#stopWatch()
      this.#realtimeDisconnected=false
      this.#reconnecting=undefined
      const desk=this.#desk
      this.#desk=undefined
      await desk?.close()
      try{
        const reset=await client.rebuildIdentity(password,{confirmed:true,identityResetProof:proof})
        clearRecovery(this.#call)
        this.#invalid=false
        this.#nextDeviceSync=0
        await this.#start()
        return {recoveryKey:reset.recoveryKey}
      }catch(e){
        if(!this.#invalid&&!this.#desk)await this.#start().catch(()=>{this.#invalid=true})
        throw e
      }
    }
    if(action==='device.trust'||action==='device.revoke'){
      const target=id(input.deviceId)
      if(target===client.session.deviceId)throw new UserError('请使用另一台已认可的设备操作')
      if(action==='device.trust')await client.trustDevice(target,string(input.challenge,256))
      else await client.call('auth.revokeDevice',{deviceId:target})
      this.#nextDeviceSync=0
      return
    }
    if(['identity.list','identity.verify','identity.renew'].includes(action))return identity(client,action,input)
    if(action==='history.export')return {recoveryKey:await client.exportHistory()}
    if(action==='history.rotate'&&input.confirmed===true)return {recoveryKey:await client.rotateHistoryKey()}
    if(action==='recovery.create'){
      const {recoveryCode}=await client.call<{recoveryCode:string}>('auth.issueRecoveryCode',{})
      return {code:recoveryCode}
    }
    if(action==='changePassword'){
      const result=await client.call<{recoveryCode?:string}>('auth.changePassword',{
        password:string(input.oldPassword,2048),newPassword:string(input.newPassword,2048),
      })
      await this.#signOut()
      return result.recoveryCode?{code:result.recoveryCode}:{ok:true}
    }
    if(!this.#desk||client.session.locked)throw new UserError('请先解锁历史资料')
    return this.#desk.action(action,input)
  }

  async #state():Promise<AppState>{
    const out=initialState(this.#installation.mode,!!this.#personal)
    if(this.#installation.mode==='remote'&&await this.#emailFlow.enabled(!this.#auth))out.emailEnabled=true
    if(!this.#auth)return out
    if(this.#resuming||this.#retryStartAt&&Date.now()>=this.#retryStartAt)await this.#resumeStart()
    if(!this.#retryStartAt&&this.#client.session.locked&&Date.now()-this.#lastUnlockCheck>=3000){
      this.#lastUnlockCheck=Date.now()
      try{
        if(await this.#client.tryDeviceUnlock())await this.#start()
      }catch(error){
        if(!networkError(error))throw error
        this.#retryStartAt=Date.now()+5_000
      }
    }
    const {accountId,username,locked,deviceId,trusted}=this.#client.session
    out.session={accountId,username,locked,deviceId,admin:this.#isAdmin,...(!locked&&trusted&&this.#email&&{email:this.#email})}
    if(this.#retryStartAt){
      if(this.#installation.requireModelSetup)out.initializing=true
      out.online=false
      out.notice='账号已登录，连接恢复后会自动同步。'
      return out
    }
    if(locked) {
      out.devices=[{id:deviceId,name:'本机',current:true,revoked:false,trusted}]
      out.notice='历史仍锁定。请使用历史恢复密钥解锁，登录或重置密码不会解开旧资料。'
      return out
    }
    if(this.#needsModel){
      out.modelSetupRequired=true
      out.settings=settings(this.#client.store,this.#installation,accountId)
      return out
    }
    const desk=this.#desk
    const online=await desk?.refreshView()
    let deviceNotice:string|undefined
    if(!this.#personal&&online&&Date.now()>=this.#nextDeviceSync){
      try{
        const {devices}=await this.#client.call<{devices:DeviceData[]}>('auth.devices')
        this.#devices=devices.map(d=>({id:d.deviceId,name:d.current?'本机':'设备 '+d.deviceId.slice(0,8),
          trusted:d.trusted,current:d.current,revoked:d.revokedAt!==undefined,canVerify:!!d.challengePublicKey}))
        this.#nextDeviceSync=Date.now()+10_000
      }catch(error){
        // An optional device-list refresh must not turn a committed command
        // into a failed operation. Hide stale trust decisions until it recovers.
        if(!networkError(error))throw error
        this.#devices=[]
        this.#nextDeviceSync=Date.now()+5_000
        deviceNotice='设备列表暂时无法同步，稍后会自动重试。'
      }
    }
    // Local sends, receipts and navigation can finish during the optional
    // device lookup. Take the view only after our last await.
    desk?.projectLocal(out)
    if(this.#realtimeDisconnected)out.realtimeDisconnected=true
    if(deviceNotice)out.notice??=deviceNotice
    out.devices=this.#devices
    return out
  }

  async #signOut(){
    this.#stopWatch()
    this.#realtimeDisconnected=false
    this.#reconnecting=undefined
    this.#auth=false
    this.#email=undefined
    this.#emailFlow.clear()
    this.#needsModel=false
    this.#isAdmin=false
    this.#devices=[]
    this.#nextDeviceSync=0
    this.#retryStartAt=0
    this.#lastUnlockCheck=0
    this.#invalid=false
    clearRecovery(this.#call)
    const prior=this.#desk
    this.#desk=undefined
    try {await prior?.close()} finally {
      // Local release takes place even when the server is unreachable.
      await this.#client.logout().catch(()=>undefined)
    }
  }

  async close(){
    this.#closed=true
    this.#stopWatch()
    this.#desk?.interrupt()
    await this.#tail
    await this.#signOut()
  }
}
