import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'

const require=createRequire(import.meta.url)
const { deployment }=require('../desktop/deployment.cjs')
const { environment }=require('../desktop/host.cjs')
const { serverBook }=require('../desktop/servers.cjs')

test('独立单机包不继承启动环境的外部服务，也不打开旧账号数据库',()=>{
  const base=join('profiles','MaxFoAIchat')
  const url='https://example.invalid'
  const target=deployment(base,{maxfoStandalone:true},url)
  assert.equal(target.standalone,true)
  assert.equal(target.endpoint,undefined)
  assert.equal(target.home,join(base,'standalone'))
  assert.equal(target.profile,join(base,'window-standalone'))
  assert.equal(serverBook(base,target),undefined)
  for(const legacy of [deployment(base,{}),deployment(base,{maxfoCloudUrl:url})]){
    assert.notEqual(target.home,legacy.home)
    assert.notEqual(target.profile,legacy.profile)
    assert.notEqual(target.appId,legacy.appId)
  }
  assert.throws(()=>deployment(base,{maxfoStandalone:true,maxfoCloudUrl:url}),/单机版/)
  const env={MAXFO_CLOUD_URL:url,maxfo_cloud_url:url,MAXFO_STANDALONE:'1'}
  const local=environment(env,'home','local-secret','local-key',true)
  assert.equal(local.MAXFO_STANDALONE,'1')
  assert.equal(Object.keys(local).some(key=>key.toLowerCase()==='maxfo_cloud_url'),false)
  const cloud=environment(env,'cloud','other-secret','other-key')
  assert.equal(cloud.MAXFO_CLOUD_URL,url)
  assert.equal(cloud.MAXFO_STANDALONE,undefined)
})
