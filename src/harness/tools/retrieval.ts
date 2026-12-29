import { harnessFunction } from '../parts/index.ts'
import { rankHybrid } from '../rag/index.ts'
import { cosine, unitVector } from '../rag/rank.ts'
import type { ToolEffect } from './types.ts'

interface Summary {
  name: string
  description: string
  service: string
  effect: ToolEffect
}

/** Only receives the already-authorized directory. The caller owns paging. */
function builtinRankTools<T extends Summary>(
  entries: readonly T[], query: string, embed?: (text: string) => readonly number[],
  identify: (entry: T, position: number) => string = (_, position) => String(position),
): string[] {
  const texts = entries.map((entry, i) => ({
    id: identify(entry, i), text: [entry.name, entry.description, entry.service].join(' '),
  }))
  const limit = entries.length
  const lexical = () => rankHybrid(texts, query, { limit }).map(hit => hit.id)
  if (!embed || !query.trim() || !limit) return lexical()

  try {
    const cache = new Map<string, number[]>()
    const encode = (text: string) => {
      let vector = cache.get(text)
      if (!vector) {
        vector = unitVector(embed(text)) ?? []
        cache.set(text, vector)
      }
      return vector
    }
    const fold = (s: string) => s.normalize('NFKC').toLowerCase()
    const q = fold(query).trim()
    const request = q.replace(/(?:有)?多少(?:个)?|(?:统计|计算|计数|数|算)(?:一下|一遍)|数一数|算一算/gu, ' 统计 ').trim()
    if (!encode(query).length && (request === q || !encode(request).length)) return lexical()
    const parts: string[] = []
    const han = /^\p{Script=Han}$/u
    const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
    const candidateWords = (source: string) => {
      const tokens = new Set<string>()
      const maxTokens = 128
      const split = source.normalize('NFKC').replace(/[a-zA-Z0-9_]+(?:[.:/-][a-zA-Z0-9_]+)*/g, id => {
        const separated = id.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.:/-]+/g, ' ')
        if (id !== separated && /[a-zA-Z0-9]/.test(id) && tokens.size < maxTokens) tokens.add(fold(id))
        return separated
      })
      let singles = ''
      for (const { segment, isWordLike } of segmenter.segment(fold(split))) {
        if (tokens.size >= maxTokens) break
        if (han.test(segment)) {
          singles += segment
          continue
        }
        if (singles) {
          tokens.add(singles)
          singles = ''
        }
        if (isWordLike && tokens.size < maxTokens) tokens.add(segment)
      }
      if (singles && tokens.size < maxTokens) tokens.add(singles)
      return [...tokens]
    }
    if (/^[a-z0-9_]+(?:[.:/-][a-z0-9_]+)*$/.test(q)) {
      parts.push(q)
    } else {
      let previousSingle = false
      for (const { segment, isWordLike } of segmenter.segment(request)) {
        const single = han.test(segment)
        if (single && previousSingle) parts[parts.length - 1] += segment
        else if (isWordLike) parts.push(segment)
        previousSingle = single
      }
    }
    const words: string[] = []
    const formsWord = (base: string, joined: string) =>
      !!base && encode(joined).some((v, j) => v !== encode(base)[j])
    for (let i = 0; i < parts.length; i++) {
      const word = parts[i]
      if (han.test(word) && !encode(word).length) {
        const left = words[words.length - 1] ?? ''
        const right = parts[i + 1] ?? ''
        if (formsWord(left, left + word)) {
          words[words.length - 1] += word
          continue
        }
        if (formsWord(right, word + right)) {
          words.push(word + right)
          i++
          continue
        }
      }
      words.push(word)
    }
    const meaningful = (word: string) =>
      /[\p{L}\p{N}]/u.test(word) && !/^(?:an|the|in|on|of|for|to|from|with|at|by|的|了|吗|呢|吧|一下|个|请)$/.test(word)
    const counting = /(?:统计|计算|计数|字数|行数|\b(?:count|calculate|number|length)\b)/.test(request)
    const variants = (word: string) => {
      if (counting) {
        if (/^(?:字|字数|字符数?|chars?|characters?)$/.test(word)) return ['字符', '字数', 'char', 'chars', 'character', 'characters']
        if (/^(?:行|行数|lines?)$/.test(word)) return ['行数', 'line', 'lines']
      }
      return [word]
    }
    const search = /^(?:search|find|lookup|locate|seek|query|检索|查找|查询|搜索|搜寻|寻找|查|搜)$/
    const evidence = (word: string) => {
      const vector = encode(word)
      return vector.length ? 'v:' + vector.join(',') : 'w:' + word
    }
    const subjects = words.filter((word, i) => meaningful(word) && (word !== 'a' || i === words.length - 1))
    const terms = [...new Set(subjects)].slice(0, 20).map(word => {
      const forms = variants(word)
      const literal = /^[a-z]$/.test(word) || forms.length > 1
      const key = literal ? 'w:' + forms[0] : search.test(word) ? 'search' : evidence(word)
      return { word, forms, literal, key, vector: literal ? [] : encode(word) }
    })
    if (!terms.length) return texts.filter((_, i) => fold(entries[i].name) === q).map(hit => hit.id)
    if (terms.length === 1 && !terms[0].literal && !terms[0].vector.length && words.length === 1) return lexical()
    const required = Math.min(2, new Set(terms.map(term => term.key)).size)
    const writing = /\b(?:write|create|add|append|insert|update|edit|modify|delete|remove|send|save|move|rename|upload|replace|patch)\b|写入|新建|创建|新增|添加|追加|插入|更新|修改|编辑|删除|移除|发送|保存|移动|重命名|上传|替换/.test(q)
    const ranked = rankHybrid(texts, query, { limit, embed: encode })
    const positions = new Map(ranked.map(({ id }, order) => [id, order]))
    return texts.flatMap(({ id, text }, i) => {
      const order = positions.get(id) ?? ranked.length + i
      const item = { entry: entries[i] }
      const name = fold(item.entry.name)
      const exact = Number(name === q)
      const tokens = new Set(candidateWords(text).filter(meaningful))
      const matches = (word: string, source: string, parts: Set<string>) =>
        parts.has(word) || (/^\p{Script=Han}{2,}$/u.test(word) && source.includes(word))
      const normalized = fold(text)
      const matched = new Set<string>()
      const used = new Set<string>()
      let named = false
      let names: Set<string> | undefined
      for (const { word, forms, vector, key } of terms) {
        if (!forms.some(form => matches(form, normalized, tokens))) continue
        matched.add(key)
        used.add(evidence(word))
        if (!vector.length && key !== 'search' &&
            matches(word, name, names ??= new Set(candidateWords(item.entry.name)))) named = true
      }
      for (const { vector, key } of terms) {
        if (!vector.length || matched.has(key)) continue
        for (const token of tokens) {
          const candidate = encode(token)
          if (!candidate.length || (cosine(vector, candidate) ?? 0) < 0.5) continue
          const proof = evidence(token)
          if (used.has(proof)) continue
          used.add(proof)
          matched.add(key)
          break
        }
      }
      const count = matched.size
      if (!exact && terms.some(term => term.literal && !matched.has(term.key))) return []
      if (!exact && count < required && !(terms.length > 2 && named)) return []
      const read = Number(!writing && /^read(?:[-_]?only)?$/i.test(item.entry.effect))
      return [{ id, exact, count, read, order }]
    }).sort((a, b) => b.exact - a.exact || b.count - a.count || b.read - a.read || a.order - b.order)
      .map(hit => hit.id)
  } catch {
    return lexical()
  }
}

export const rankTools = harnessFunction('rankTools', builtinRankTools, import.meta.url)
