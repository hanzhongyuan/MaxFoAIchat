import { randomUUID,createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sanitizeText } from '../../src/harness/copies/index.ts'
import { waitForReply } from '../wait-for-reply.ts'

export interface Question {
  role:string
  ref:string
  input:{model:string,messages:{role:string,content:string}[],tools?:unknown[]}
  reply:string
}
type Commit=()=>string|void
export type Responder=((q:Readonly<Question>,signal:AbortSignal,stage?:(commit:Commit)=>void)=>Promise<string>) &
  { readonly answerBinding?:'sha256-capture-v1' }
export function fingerprint(value:string|Uint8Array) { return createHash('sha256').update(value).digest('hex') }

/** Injected only into the isolated review process. There is no HTTP listener or network fallback. */
export class InProcessModel {
  readonly endpoint='http://127.0.0.1:1/'+randomUUID()+'/v1'
  readonly name='本次会话协作测试'
  readonly pending=new Map<string,Question>()
  readonly receipts:{ref:string,role:string,digest:string}[]=[]
  readonly #answer:Responder
  readonly #closed=new AbortController()
  readonly #scope:Set<string>
  readonly #seen=new Set<string>()
  readonly #transmissions=new Map<string,string>()
  readonly #captures=new Map<string,string>()
  constructor(roles:readonly string[],answer:Responder){
    if(!roles.length||roles.some(role=>!/^[a-z][a-z0-9-]{0,47}$/u.test(role)))throw new Error('无效的答复岗位')
    this.#scope=new Set(roles)
    this.#answer=answer
  }

  readonly fetch:typeof globalThis.fetch=async (url,init)=>{
    const fail=()=>Response.json({error:{message:'本轮不接受这个请求'}},{status:400})
    if(this.#closed.signal.aborted||String(url)!==this.endpoint+'/chat/completions'||init?.method!=='POST'||
      typeof init.body!=='string'||init.body.length>200_000||new Headers(init.headers).has('authorization'))return fail()
    const signal=init.signal?AbortSignal.any([init.signal,this.#closed.signal]):this.#closed.signal
    signal.throwIfAborted()
    const input=JSON.parse(init.body) as Question['input']
    if(input.model!==this.name||!Array.isArray(input.messages)||!input.messages.length||
      input.messages.some(m=>typeof m?.content!=='string'||!['user','system','assistant','tool'].includes(m.role)))return fail()
    const user=input.messages.findLast(m=>m.role==='user')?.content??''
    const role=/^【本轮岗位 ([a-z][a-z0-9-]*)】/u.exec(user)?.[1]??'auxiliary'
    if(!this.#scope.has(role)) return fail()
    const transmission=new Headers(init.headers).get('X-Client-Request-Id')
    if(!transmission||this.#seen.has(transmission))return fail()
    this.#seen.add(transmission)
    const ref=fingerprint(JSON.stringify([transmission,role,input]))
    const question:Question={role,ref,input,reply:role+'-'+ref.slice(0,16)+'.md'}
    this.pending.set(ref,question)
    try{
      // A responder may ignore cancellation. Stop waiting without recording a
      // late answer, and remove the listener when a prompt completes normally.
      let commit:Commit|undefined
      const answer=this.#answer(structuredClone(question),signal,save=>{commit=save})
      const stopped=Promise.withResolvers<never>()
      using listener=addAbortListener(signal,()=>stopped.reject(signal.reason))
      const content=(await Promise.race([answer,stopped.promise])).trim()
      signal.throwIfAborted()
      if(!content||content.length>64_000||sanitizeText(content,{source:'text'}).status!=='complete')return fail()
      // Only completed replies get a witness. Keep transport metadata out of
      // Question, the blind responder's input and the model response body.
      const raw=commit?.()
      if(raw)this.#captures.set(ref,raw)
      else if(this.#answer.answerBinding)throw new Error('缺少答复实收摘要')
      this.#transmissions.set(ref,transmission)
      this.receipts.push({role,ref,digest:fingerprint(content)})
      return Response.json({id:'review-'+ref,model:this.name,choices:[
        {index:0,message:{role:'assistant',content},finish_reason:'stop'},
      ]})
    }finally{this.pending.delete(ref)}
  }
  transmissionId(ref:string){return this.#transmissions.get(ref)}
  captureHash(ref:string){return this.#captures.get(ref)}
  close(){this.#closed.abort()}
}

export function writeNew(path:string,content:unknown){
  writeFileSync(path,typeof content==='string'?content:JSON.stringify(content,null,2)+'\n',{flag:'wx',mode:0o600})
}

function realDirectory(path:string){
  const stat=lstatSync(path)
  if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync.native(path)!==path)throw new Error('审查目录已变化')
}

export function localAnswers(directory:string):Responder {
  const root=realpathSync.native(resolve(directory))
  const inbox=join(root,'requests'),outbox=join(root,'answers'),captured=join(root,'captured')
  for(const path of [inbox,outbox,captured])mkdirSync(path,{mode:0o700})
  const respond:Responder=async(q,signal,stage)=>{
    signal.throwIfAborted()
    if(!/^[a-z][a-z0-9-]*-[a-f0-9]{16}\.md$/u.test(q.reply))throw new Error('答复编号无效')
    realDirectory(inbox)
    realDirectory(outbox)
    const output=join(outbox,q.reply)
    if(existsSync(output))throw new Error('不复用旧答复')
    const name=q.reply.slice(0,-3)+'.json'
    writeNew(join(inbox,name),q)
    console.log('已派工',q.role,'requests/'+name,'→ answers/'+q.reply)
    return waitForReply(output,signal,300,()=>{
      realDirectory(outbox)
      const file=lstatSync(output)
      if(!file.isFile()||file.nlink!==1||file.size>256_000||realpathSync.native(output)!==output)throw new Error('答复文件无效')
      return readFileSync(output)
    },bytes=>{
      let text:string
      try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)}
      catch{throw new Error('答复文件不是有效的 UTF-8 文本')}
      if(text.trim()){
        stage?.(()=>{
          signal.throwIfAborted()
          realDirectory(captured)
          writeFileSync(join(captured,q.reply),bytes,{flag:'wx',mode:0o600})
          // Hash the bytes actually accepted, never a later read of either file.
          return fingerprint(bytes)
        })
        return text
      }
    })
  }
  return Object.assign(respond,{answerBinding:'sha256-capture-v1' as const})
}
