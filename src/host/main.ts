import {existsSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {answerHostHeartbeat} from '../kernel/assembly/watchdog.ts'
import {createCloud,createCloudClient} from '../cloud/index.ts'
import {SqliteStore} from '../kernel/store/index.ts'
import {listenHost} from './http.ts'
import {HarnessDesk} from './harness-local.ts'
import type {Connection} from './session.ts'

export interface AppOptions {
  /** Explicit opt-in for the isolated local desktop, never a renderer option. */
  standalone?:boolean
  /** Embedded integrations with their own acceptance process can opt out. */
  managerReview?:boolean
  home:string
  port?:number
  cloudUrl?:string
  connection?:Connection
  /** In-process embedders can manage models themselves. The cloud desktop always requires setup. */
  requireModelSetup?:boolean
  vaultKey?:string
  secret?:string
  webRoot?:string
  adminIds?:string[]
}

export async function openApp(options:AppOptions){
  const remote=!!(options.cloudUrl||options.connection)
  const standalone=options.standalone===true
  if(standalone&&remote)throw new Error('单机版只允许使用本机内置服务')
  if(!standalone&&(existsSync(join(options.home,'personal','identity.sealed'))||
    existsSync(join(options.home,'identity.sealed'))))throw new Error('单机版专用目录不能用于账号登录')
  // These modules reach Harness at import time. In the CLI, defer them until
  // main() has removed the desktop bootstrap values from the environment.
  const harness=new HarnessDesk(standalone?join(options.home,'personal'):options.home)
  await harness.start()
  const [{installation},{Session},{standaloneProfile}]=await Promise.all([
    import('./config.ts'),import('./session.ts'),import('./standalone.ts'),
  ])
  const personal=standalone?await standaloneProfile(options.home,options.secret,options.vaultKey):undefined
  const config=personal?.config??installation(options.home,remote?'remote':'embedded',options.vaultKey)
  harness.recordStartup()
  config.harness=harness
  config.managerReview=options.managerReview??true
  config.requireModelSetup=remote&&(options.requireModelSetup??!!options.cloudUrl)
  let db:SqliteStore|undefined
  try {
    if(!remote)db=new SqliteStore(join(config.home,'embedded','routing.sqlite'))
    const connection=options.connection??(db?createCloud(db,{
      auth:{adminAccountIds:options.adminIds??[]},files:{objectRoot:join(config.home,'embedded','vault')},
    }):createCloudClient(options.cloudUrl!))
    const host=await listenHost({port:options.port,secret:options.secret,webRoot:options.webRoot,
      open:()=>new Session(config,connection,personal?.enter)})
    let closing:Promise<void>|undefined
    return {url:host.url,close:()=>closing??=host.close().finally(()=>{db?.close();config.master.fill(0)})}
  }catch(error){
    db?.close()
    config.master.fill(0)
    throw error
  }
}

async function main(){
  const {MAXFO_SECRET:secret,MAXFO_VAULT_KEY:vaultKey,MAXFO_STANDALONE:standalone}=process.env
  delete process.env.MAXFO_SECRET
  delete process.env.MAXFO_VAULT_KEY
  delete process.env.MAXFO_STANDALONE
  const home=resolve(process.env.MAXFO_HOME??'.local/desktop')
  const port=Number(process.env.MAXFO_PORT??'3789')
  if(!Number.isInteger(port)||port<0||port>65535)throw new Error('Invalid port')
  if(secret&&(!vaultKey||secret.length<24))throw new Error('Invalid desktop bootstrap')
  const app=await openApp({home,port,secret,vaultKey,standalone:standalone==='1',cloudUrl:process.env.MAXFO_CLOUD_URL,
    adminIds:process.env.MAXFO_ADMIN_IDS?.split(',').map(id=>id.trim()).filter(Boolean)})
  const stop=()=>{
    void app.close().then(()=>{process.exitCode=0},()=>{process.exitCode=1}).finally(()=>{
      if(process.connected)process.disconnect()
    })
  }
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  if(process.send){
    answerHostHeartbeat()
    process.on('message',m=>{if(m&&typeof m==='object'&&'type' in m&&m.type==='shutdown')stop()})
    process.once('disconnect',stop)
  }
  console.log(JSON.stringify({type:'ready',url:app.url}))
  if(!secret)console.log('协作台已启动，请在本机浏览器打开 '+app.url+' 。按 Ctrl+C 安全退出。')
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(async (error)=>{
    if(process.env.MAXFO_HARNESS_DIR){
      const {HarnessPartError}=await import('../harness/parts/index.ts')
      if(error instanceof HarnessPartError){
        console.error(error.message)
        // EX_CONFIG lets the desktop report the cause without forwarding stderr.
        process.exitCode=78
        return
      }
    }
    const code=(error as NodeJS.ErrnoException)?.code
    console.error(code==='EADDRINUSE'?'本机端口已占用，请调整 MAXFO_PORT 后再试。'
      :'本机服务启动失败，请核对数据目录、设备密钥、服务地址和运行环境。')
    process.exitCode=1
  })
}
