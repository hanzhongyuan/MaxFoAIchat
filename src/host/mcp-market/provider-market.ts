import { flowStep } from '../task-flow.ts'
import { boundedJson, type Context, isoDay, provider, ProviderError, record, schema, tool } from './provider-kit.ts'

const names = { '000001': '上证指数', '000300': '沪深300' } as const
type SymbolCode = keyof typeof names
type Observation = { date: string, close: number }
const source = 'https://www.sse.com.cn/'
const timezone = 'Asia/Shanghai'
const usage = '仅供非商业查询，须遵守上海证券交易所网站法律声明，未经书面许可不得转售。仅提供历史数据，不构成投资建议。'
const day = 86_400_000
const invalid = () => new ProviderError('上交所指数行情不完整或格式异常，未计算涨跌幅。请稍后重试。')

// SSE holiday notices. Weekends remain closed even on make-up working days.
// https://www.sse.com.cn/disclosure/announcement/general/c/c_20241223_10767108.shtml
// https://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml
// https://www.sse.com.cn/disclosure/announcement/general/c/c_20261223_10841920.shtml
const closed = new Set([
  '20250101','20250128','20250129','20250130','20250131','20250203','20250204','20250404','20250501','20250502',
  '20250505','20250602','20251001','20251002','20251003','20251006','20251007','20251008',
  '20260101','20260102','20260216','20260217','20260218','20260219','20260220','20260223','20260406','20260501',
  '20260504','20260505','20260619','20260925','20261001','20261002','20261005','20261006','20261007',
  '20270101','20270205','20270208','20270209','20270210','20270211','20270212','20270405','20270503','20270504',
  '20270505','20270609','20270915','20271001','20271004','20271005','20271006','20271007',
])
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
function tradingDay(ms: number) {
  const weekday = new Date(ms).getUTCDay()
  return weekday !== 0 && weekday !== 6 && !closed.has(dateOf(ms).replaceAll('-', ''))
}

async function get(ctx: Context, endpoint: string) {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(8_000)])
  signal.throwIfAborted()
  const abort = Promise.withResolvers<never>()
  const stop = () => abort.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  try {
    const response = await Promise.race([abort.promise, ctx.fetch(endpoint, {
      method: 'GET', headers: { Accept: 'application/json' }, signal,
      redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    })])
    if (response.status !== 200 || response.redirected || (response.url && response.url !== endpoint) ||
        response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      void response.body?.cancel().catch(() => {})
      if (response.status === 429) throw new ProviderError('上交所行情查询已限流，请稍后重试。')
      throw invalid()
    }
    return await boundedJson(response, 8192, signal)
  } catch (err) {
    ctx.signal.throwIfAborted()
    if (signal.aborted) throw new ProviderError('指数行情查询超时，未获得可核验的收盘数据。')
    if (err instanceof ProviderError) throw err
    throw new ProviderError('未能获取上交所指数行情，请检查网络后重试。')
  } finally { signal.removeEventListener('abort', stop) }
}

function observations(body: unknown, symbol: SymbolCode, requestedAt: number, now: number) {
  if (!record(body) || body.code !== symbol || body.error || !Array.isArray(body.kline)) throw invalid()
  const { begin, end, total, kline } = body
  if (!kline.length) throw new ProviderError('上交所未返回该指数的收盘数据。')
  if (typeof begin !== 'number' || !Number.isSafeInteger(begin) || begin < 0 ||
      typeof end !== 'number' || !Number.isSafeInteger(end) || end !== total ||
      end - begin !== kline.length || kline.length > 12) throw invalid()

  // Shanghai has no daylight saving time. Exclude any live, provisional daily bar.
  // https://one.sse.com.cn/onething/gptz/  Closing auction ends at 15:00 local.
  const local = now + 8 * 3_600_000
  const today = Math.floor(local / day) * day
  const closeTime = today + (15 - 8) * 3_600_000
  if (requestedAt < closeTime && now >= closeTime && tradingDay(today)) {
    throw new ProviderError('本次查询跨过收盘时刻，请重新查询，以免误用盘中点位。')
  }
  const cutoff = now >= closeTime ? today : today - day
  const rows: Observation[] = []
  let last = 0
  for (const row of kline) {
    if (!Array.isArray(row) || row.length !== 2) throw invalid()
    const [raw, close] = row
    if (typeof raw !== 'number' || !/^\d{8}$/.test(String(raw)) || typeof close !== 'number' ||
        !Number.isFinite(close) || close <= 0 || close > 1_000_000 || Number(close.toFixed(4)) !== close) throw invalid()
    const date = String(raw).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
    const ms = isoDay(date)
    if (ms <= last || ms > today || !tradingDay(ms)) throw invalid()
    last = ms
    if (ms <= cutoff) rows.push({ date, close })
  }
  if (rows.length < 6) throw new ProviderError('缺少五个已收盘交易日或前一交易日的基准收盘，无法核实涨跌幅。')
  const recent = rows.slice(-6)
  // Never silently bridge a missing weekday. An unscheduled closure or an
  // unconfirmed holiday outside the notices above fails closed as a gap.
  let expected = cutoff
  for (let i = recent.length - 1; i >= 0; i--) {
    while (!tradingDay(expected)) expected -= day
    if (recent[i].date !== dateOf(expected)) {
      throw new ProviderError('上交所数据尚未更新、交易日缺漏或休市安排待核实，无法确认最近五个交易日。')
    }
    expected -= day
  }
  const monday = today - (new Date(today).getUTCDay() + 6) % 7 * day
  const previousWeekClose = recent.findLast(row => row.date >= dateOf(monday - 7 * day) && row.date < dateOf(monday)) ?? null
  return { recent, previousWeekClose }
}

function movement(before: number, after: number) {
  // Quotes are in ten-thousandths of an index point. Round only the final percentage.
  const base = Math.round(before * 10_000)
  const delta = Math.round(after * 10_000) - base
  return { change: delta / 10_000, changePct: Number((delta * 100 / base).toFixed(4)) }
}
const signed = (value: number) => (value > 0 ? '+' : '') + value
const week = tool<{ symbol: SymbolCode }>('index_week',
  '查询上证指数或沪深300最近五个已收盘交易日的点位、逐日涨跌幅和五日累计涨跌幅，区分窗口前收盘和上个自然周收盘。' + usage,
  schema({ symbol: { type: 'string', enum: Object.keys(names), description: '000001 为上证指数，000300 为沪深300。仅查指数，不查个股。' } }),
  async ({ symbol }, ctx) => {
    const endpoint = 'https://yunhq.sse.com.cn:32042/v1/sh1/dayk/' + symbol + '?select=date,close&begin=-13&end=-1'
    const requestedAt = Date.now()
    const { recent, previousWeekClose, now } = await flowStep({kind:'network', title:'上交所指数收盘行情查询'}, async () => {
      const body = await get(ctx, endpoint)
      const now = Date.now()
      return { ...observations(body, symbol, requestedAt, now), now }
    })
    const baseline = recent[0]
    const daily = recent.slice(1).map((row, i) => ({ ...row, ...movement(recent[i].close, row.close) }))
    const latest = daily[daily.length - 1]
    const { change, changePct } = movement(baseline.close, latest.close)
    const name = names[symbol]
    const lines = [
      name + '（' + symbol + '）最近五个已收盘交易日，截至北京时间 ' + latest.date + ' 收盘。',
      '五日计算基准 ' + baseline.date + ' 收盘 ' + baseline.close + ' 点。',
      ...daily.map(row => row.date + ' 收盘 ' + row.close + ' 点，较前收盘 ' + signed(row.change) + ' 点（' + signed(row.changePct) + '%）。'),
      '五日累计 ' + signed(change) + ' 点（' + signed(changePct) + '%）。',
      previousWeekClose ? '上个自然周末次收盘 ' + previousWeekClose.date + '，' + previousWeekClose.close + ' 点。'
        : '上个自然周无交易日，没有该周收盘值。',
      '数据来源为上海证券交易所（' + source + '），涨跌幅由收盘点位计算。' + usage,
    ]
    return { text: lines.join('\n'), data: { symbol, name, timezone, asOf: latest.date, baseline, previousWeekClose, daily,
      change, changePct, source, endpoint, retrievedAt: new Date(now).toISOString() } }
  }, true)

export const marketProviders = [
  provider({ id: 'market-index', name: '上交所指数收盘行情', source,
    description: '查询上证指数、沪深300最近一周的五个已收盘交易日，含逐日收盘点位、涨跌幅和上周基准。',
    permission: '仅在查询时向上海证券交易所请求指定指数的公开日线。只发送固定指数代码和日期、收盘字段选择，不发送聊天、文件或账号。',
    keywords: ['股票','指数','股票指数','上证指数','沪深300','沪深 300','上证综指','A股','股市','大盘','行情','最近一周','收盘','涨跌幅','000001','000300','index'],
    note: usage }, [week]),
]
