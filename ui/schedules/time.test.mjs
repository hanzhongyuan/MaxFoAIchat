import assert from 'node:assert/strict'
import { test } from 'node:test'
import { firstDispatches, scheduleTime, scheduleZone } from './time.ts'

test('周期任务只接受可用的命名时区，不将偏移或无效输入当作本机时区',()=>{
  assert.equal(scheduleZone(' America/New_York '),'America/New_York')
  assert.equal(scheduleZone('UTC'),'UTC')
  for(const input of ['', ' ', 'Moon/Invalid', '+08:00', '-03', 'Asia/Shanghai\0','A'.repeat(129)]){
    assert.equal(scheduleZone(input),undefined,input)
    assert.equal(firstDispatches('2099-01-01T10:00',input),undefined,input)
  }
  for(const input of ['', '2023-02-29T00:00', '2024-01-02T24:00', '2026-01-01T12:00Z',
    '2026-01-01T12:00:01', '0001-01-01T00:00', '1970-01-01T00:00', '9999-01-01T00:00']){
    assert.equal(firstDispatches(input,'UTC'),undefined,input)
  }
  assert.equal(firstDispatches('1969-12-31T19:01','America/New_York')[0].at,60_000)
})

test('纽约夏令时跳过的分钟不可选，重复分钟按实际派工时间排序',()=>{
  const zone='America/New_York'
  assert.deepEqual(firstDispatches('2026-03-08T02:30',zone),[])
  assert.deepEqual(firstDispatches('2026-11-01T01:30',zone),[
    {at:Date.parse('2026-11-01T05:30Z'),offset:'UTC-04:00'},
    {at:Date.parse('2026-11-01T06:30Z'),offset:'UTC-05:00'},
  ])
  assert.deepEqual(firstDispatches('2026-03-08T03:00',zone),[
    {at:Date.parse('2026-03-08T07:00Z'),offset:'UTC-04:00'},
  ])
})

test('半小时钟表变化、整日跳过、非整点时差与跨日显示',()=>{
  const zone='Australia/Lord_Howe'
  assert.deepEqual(firstDispatches('2026-10-04T02:15',zone),[])
  assert.deepEqual(firstDispatches('2026-04-05T01:45',zone),[
    {at:Date.parse('2026-04-04T14:45Z'),offset:'UTC+11:00'},
    {at:Date.parse('2026-04-04T15:15Z'),offset:'UTC+10:30'},
  ])
  assert.deepEqual(firstDispatches('2011-12-30T12:00','Pacific/Apia'),[])
  const first=firstDispatches('2024-02-29T00:00','Asia/Kathmandu')
  assert.deepEqual(first,[{at:Date.parse('2024-02-28T18:15Z'),offset:'UTC+05:45'}])
  assert.match(scheduleTime({timeZone:'Asia/Kathmandu',cadence:'daily'},first[0].at),/00:00/)
  assert.match(scheduleTime({timeZone:'UTC',cadence:'daily'},first[0].at),/18:15/)
})
