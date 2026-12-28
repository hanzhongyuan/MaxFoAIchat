import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,writeFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listenHost, UserError } from '../src/host/http.ts'
import type { AppState } from '../src/shared/api.ts'

test('Host window credential is opaque, session-bound, and never exposed in the response data',async t=>{
  const root=await mkdtemp(join(tmpdir(),'maxfo-http-'))
  await writeFile(join(root,'index.html'),'<title>测试</title>')
  let opened=0
  let closed=0
  const host=await listenHost({
    secret:'test-only',webRoot:root,open(){
      const id=++opened
      return {
        async call(action,input) {
          if(action==='fail') throw new Error('internal private string')
          if(action==='invalid') throw new UserError('名称不能为空')
          return {data:{notice:String(id)} as AppState,result:input.test}
        },
        close(){ closed++ },
      }
    },
  })
  t.after(async()=>{await host.close(); await rm(root,{recursive:true,force:true})})
  const headers={'X-Maxfo-Secret':'test-only'}
  const {url}=host
  assert.equal((await fetch(url)).status,403)
  const cookie=async()=>{
    const res=await fetch(url,{headers})
    assert.equal(res.status,200)
    const raw=res.headers.get('set-cookie')!
    assert.match(raw,/HttpOnly; SameSite=Strict/)
    assert.match(res.headers.get('content-security-policy')!,/frame-ancestors 'none'/)
    return raw.split(';')[0]
  }
  const a=await cookie()
  const b=await cookie()
  assert.notEqual(a,b)
  const post=(cookie:string,action='state',more:Record<string,string>={})=>fetch(url+'/api',{
    method:'POST',headers:{...headers,cookie,'content-type':'application/json',...more},body:JSON.stringify({action,input:{test:'中文'}}),
  })
  assert.equal((await post('')).status,401)
  assert.equal((await post(a,'state',{'sec-fetch-site':'cross-site'})).status,403)
  assert.equal((await post(a,'state',{origin:'https://unrelated.invalid'})).status,403)
  assert.equal((await post(a,'state',{'content-type':'text/plain'})).status,415)
  assert.equal((await post(a,'../../etc')).status,400)
  assert.equal((await fetch(url+'/src/host/main.ts',{headers})).status,404)
  assert.equal((await fetch(url+'/.env',{headers})).status,404)
  assert.deepEqual(await (await post(a)).json(),{data:{notice:'1'},result:'中文'})
  assert.deepEqual(await (await post(b)).json(),{data:{notice:'2'},result:'中文'})
  assert.deepEqual(await (await post(a,'invalid')).json(),{error:'名称不能为空'})
  assert.doesNotMatch(await (await post(a,'fail')).text(),/private/)
  await host.close()
  assert.equal(closed,2)
})
