import type { Store } from '../kernel/store/index.ts'
import { open, seal } from '../app/sync/envelope.ts'
import type { Agent, Input } from '../shared/api.ts'
import { isPreset, photoPrefix, photoSize } from '../shared/agent-avatars.ts'
import { UserError } from './http.ts'

const bucket = 'app.local.agent-avatars'
const entryKey = (account:string,agent:string) => JSON.stringify([account,agent])

// Accept one opaque canvas VP8 frame. Chromium can also add an sRGB profile
// before the frame. No external sources, additional frames or EXIF payloads.
function isPhoto(value:unknown): value is string {
  if(typeof value!=='string' || !value.startsWith(photoPrefix) || value.length>65536) return false
  const base64=value.slice(photoPrefix.length)
  const bytes=Buffer.from(base64,'base64')
  if(bytes.length<30 || bytes.toString('base64')!==base64) return false
  const tag=(at:number)=>bytes.toString('latin1',at,at+4)
  if(tag(0)!=='RIFF'||bytes.readUInt32LE(4)!==bytes.length-8||tag(8)!=='WEBP')return false
  let at=12
  if(tag(at)==='VP8X'){
    if(bytes.length<38 || bytes.readUInt32LE(16)!==10 || bytes.readUInt32LE(20)!==32 ||
      bytes.readUIntLE(24,3)!==photoSize-1 || bytes.readUIntLE(27,3)!==photoSize-1 || tag(30)!=='ICCP')return false
    const profile=bytes.readUInt32LE(34)
    at=38+profile+(profile%2)
  }
  if(at+18>bytes.length || tag(at)!=='VP8 ')return false
  const length=bytes.readUInt32LE(at+4)
  return length+(length%2)===bytes.length-at-8 && bytes.readUIntLE(at+11,3)===0x2a019d &&
    bytes.readUInt16LE(at+14)===photoSize && bytes.readUInt16LE(at+16)===photoSize
}

export function setLocalPortrait(store:Store, master:Uint8Array, account:string, cards:Agent[], input:Input) {
  const card=cards.find(a=>a.id===input.agentId && a.ownerId===account)
  if(!card) throw new UserError('只能更换自己拥有的智能体头像')
  const key=entryKey(account,card.id)
  const value=input.avatar
  if(value===null) { store.delete(bucket,key); return }
  if(!isPreset(value) && !isPhoto(value)) throw new UserError('头像格式不符合要求，请重新选择图片')
  store.set(bucket,key,seal(master,[bucket,key],value))
}

// Attach at the renderer boundary only. Never mutate a shared card or a model input.
export function displayCards(store:Store, master:Uint8Array, account:string, cards:Agent[]): Agent[] {
  const saved=new Map(store.entries<string>(bucket))
  return cards.map(card=>{
    const { avatar: _ignored, ...clean }=card
    const key=entryKey(account,card.id)
    const record=saved.get(key)
    if(record && card.ownerId===account) {
      try {
        const value=open<string>(master,[bucket,key],record)
        if(isPreset(value)||isPhoto(value)) return {...clean,avatar:value}
      } catch { /* A damaged local preference should not hide a conversation. */ }
    }
    return clean
  })
}
