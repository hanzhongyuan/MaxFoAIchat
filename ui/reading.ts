import type { Message } from '../src/shared/api.ts'
import type { ReadingAnchor } from './drafts.ts'

// The DOM can have hundreds of variable-height messages. A binary search finds
// the reader's first visible post without measuring every post on every scroll.
export function readingAnchor(feed:HTMLElement, rows:Message[], nodes:Map<string,HTMLElement>): ReadingAnchor | undefined {
  const top=feed.getBoundingClientRect().top
  let low=0, high=rows.length
  while (low<high) {
    const mid=Math.floor((low+high)/2)
    const node=nodes.get(rows[mid].id)
    if(!node) return
    if(node.getBoundingClientRect().bottom<=top) low=mid+1
    else high=mid
  }
  const row=rows[low]
  const node=row && nodes.get(row.id)
  if(!node || row.seq<=0) return
  const offset=Math.round(top-node.getBoundingClientRect().top)
  return {seq:row.seq,offset:Math.max(-1_000_000,Math.min(offset,1_000_000))}
}

export function positionAt(feed:HTMLElement, rows:Message[], nodes:Map<string,HTMLElement>, anchor:ReadingAnchor) {
  const row=rows.find(m=>m.seq===anchor.seq)
  const node=row && nodes.get(row.id)
  if(!node) return false
  const rect=node.getBoundingClientRect()
  const visibleOffset=Math.max(-feed.clientHeight+1,Math.min(anchor.offset,rect.height-1))
  feed.scrollTop+=rect.top-feed.getBoundingClientRect().top+visibleOffset
  return true
}

// Loading the page around a bookmark can leave a gap before the recent window.
// The UI makes that gap explicit and offers to fetch it in chronological order.
export function messageGap(rows:Message[]) {
  for(let i=1;i<rows.length;i++){
    const first=rows[i-1].seq+1
    if(first>1 && rows[i].seq>first) return {first,end:rows[i].seq,index:i}
  }
}
