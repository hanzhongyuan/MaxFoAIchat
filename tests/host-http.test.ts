import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,writeFile,rm } from 'node:fs/promises'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listenHost, UserError } from '../src/host/http.ts'
import type { AppState } from '../src/shared/api.ts'

test('桌面自动分配到 Fetch 限制的端口时，先释放再重选，首页与会话可正常使用',async t=>{
  const root=await mkdtemp(join(tmpdir(),'maxfo-port-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await writeFile(join(root,'index.html'),'<title>登录</title>')
  // Keep real ephemeral listeners, without requiring port 6666 to be free.
  const address=Server.prototype.address
  let offered=false,released=false,opened=0
  t.mock.method(Server.prototype,'address',function(this:Server){
    const actual=address.call(this)
    if (!actual || typeof actual==='string') return actual
    assert.equal(actual.address,'127.0.0.1')
    if (!offered) {
      offered=true
      this.once('close',()=>{released=true})
      return {...actual,port:6666}
    }
    assert.ok(released)
    return actual
  })
  const outbound=t.mock.method(globalThis,'fetch',()=>assert.fail('启动时不应发送网络探测请求'))
  const host=await listenHost({
    port:0,webRoot:root,secret:'local-only',open(){
      opened++
      return {async call(){return {data:{online:true} as AppState}},close(){}}
    },
  })
  t.after(()=>host.close())
  assert.equal(outbound.mock.callCount(),0)
  outbound.mock.restore()
  assert.ok(offered && released)
  assert.equal(opened,0)
  const url=new URL(host.url)
  assert.equal(url.hostname,'127.0.0.1')
  assert.ok(Number(url.port)>=1024)
  assert.notEqual(url.port,'6666')
  const headers={'x-maxfo-secret':'local-only'}
  assert.equal((await fetch(url)).status,403)
  const page=await fetch(url,{headers})
  assert.equal(page.status,200)
  assert.equal(await page.text(),'<title>登录</title>')
  assert.equal(opened,1)
  const cookie=page.headers.get('set-cookie')!.split(';')[0]
  assert.ok(cookie.startsWith('maxfo_'+url.port+'='))
  const state=await fetch(host.url+'/api',{
    method:'POST',headers:{...headers,cookie,'content-type':'application/json'},
    body:JSON.stringify({action:'state'}),
  })
  assert.deepEqual(await state.json(),{data:{online:true}})
})

test('自动端口全部不可用时有限次退出，每次都释放本机监听',async t=>{
  const address=Server.prototype.address
  let attempts=0,released=0
  t.mock.method(Server.prototype,'address',function(this:Server){
    const actual=address.call(this)
    if (!actual || typeof actual==='string') return actual
    assert.equal(attempts,released)
    attempts++
    this.once('close',()=>{released++})
    return {...actual,port:6666}
  })
  await assert.rejects(listenHost({open:()=>assert.fail('不应创建窗口')}),/没有可用端口/)
  assert.ok(attempts>1)
  assert.equal(attempts,8)
  assert.equal(attempts,released)
})

test('自动分配只跳过桌面低位端口和 Fetch 限制项，保留相邻普通端口',async t=>{
  const address=Server.prototype.address
  const outbound=t.mock.method(globalThis,'fetch',()=>assert.fail('启动时不应发送网络探测请求'))
  for (const ports of [
    [1023,1024],
    [1719,1720,1723,2049,3659,4045,4190,1721],
    [5060,5061,6000,6566,6665,6666,6667,6664],
    [6668,6669,6679,6697,10080,6670],
  ]) {
    let index=0
    const offered=t.mock.method(Server.prototype,'address',function(this:Server){
      const actual=address.call(this)
      return actual && typeof actual!=='string' ? {...actual,port:ports[index++]} : actual
    })
    const host=await listenHost({port:0,open:()=>assert.fail('不应创建窗口')})
    try {
      assert.equal(host.url,'http://127.0.0.1:'+ports.at(-1))
      assert.equal(index,ports.length)
    } finally {
      await host.close()
      offered.mock.restore()
    }
  }
  assert.equal(outbound.mock.callCount(),0)
})

test('显式指定的本机端口已被占用时保留绑定错误，不擅自换端口',async t=>{
  const options={open:()=>assert.fail('不应创建窗口')}
  const host=await listenHost(options)
  t.after(()=>host.close())
  const port=Number(new URL(host.url).port)
  await assert.rejects(listenHost({...options,port}),{code:'EADDRINUSE'})
  assert.equal((await fetch(host.url+'/health')).status,200)
})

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
