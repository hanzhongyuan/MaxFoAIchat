import { sanitizeText } from '../../harness/copies/index.ts'
import { flowStep } from '../task-flow.ts'
import { boundedJson, type Context, isoDay, provider, ProviderError, record, schema, tool } from './provider-kit.ts'

const urls = {
  search: 'https://geocoding-api.open-meteo.com/v1/search',
  forecast: 'https://api.open-meteo.com/v1/forecast',
  gfs: 'https://api.open-meteo.com/v1/gfs',
}
const usage = 'Open-Meteo 公共接口仅限非商业用途，有调用限额。使用时须保留数据署名。'
const permission = '安装仅在本机校验。按城市查询时向 Open-Meteo 发送地名和可选国家代码，预报请求只需经纬度。不会读取设备定位。'
const attribution = '天气数据来自 Open-Meteo（https://open-meteo.com/），按 CC BY 4.0 摘取并翻译。'
const geoCredit = '地名数据来自 GeoNames（https://www.geonames.org/），由 Open-Meteo 提供。'
/** Only the bundled adapter can supply these exact, static credit lines. */
function modelName(model: 'forecast' | 'gfs') {
  return model === 'forecast' ? 'Open-Meteo 自动选模' : 'Open-Meteo NOAA GFS（北美可结合 RRFS）'
}
export function forecastCredit(model: 'forecast' | 'gfs', byCity: boolean) {
  return {
    model: modelName(model),
    attribution: attribution + (byCity ? geoCredit : ''),
    license: 'https://creativecommons.org/licenses/by/4.0/',
    endpoints: byCity ? [urls.search, urls[model]] : [urls[model]],
  }
}
const keywords = ['天气','预报','天气预报','实时天气','下雨','降雨','气温','温度','风速','经纬度','weather','forecast','open-meteo']
const invalid = () => new ProviderError('天气服务返回的数据不完整或格式异常，请稍后再试。')

// Shared by both models. Count geocoding separately from forecasting, including failed requests.
// https://open-meteo.com/en/terms — upstream limits apply across all users of an IP address.
const recent: number[] = []
function reserve() {
  const now = Date.now()
  while (recent.length && recent[0] <= now - 86400000) recent.shift()
  const full = (count: number, period: number) => recent.length >= count && recent[recent.length - count] > now - period
  if (recent.length >= 9999 || full(4999, 3600000) || full(599, 60000)) {
    throw new ProviderError('天气请求次数已达本机限制，请稍后再试。')
  }
  recent.push(now)
}

async function get<T>(ctx: Context, path: keyof typeof urls, fields: Record<string, string>,
  decode: (data: Record<string, unknown>) => T) {
  const url = urls[path] + '?' + new URLSearchParams(fields)
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)])
  signal.throwIfAborted()
  reserve()
  const title = path === 'search' ? 'Open-Meteo 地名查询' :
    path === 'gfs' ? 'Open-Meteo GFS 天气预报' : 'Open-Meteo 天气预报'
  return flowStep({kind:'network', title}, async () => decode(await weatherJson(ctx, url, signal)))
}

async function weatherJson(ctx: Context, url: string, signal: AbortSignal) {
  const abort = Promise.withResolvers<never>()
  const stop = () => abort.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  try {
    const response = await Promise.race([abort.promise, ctx.fetch(url, {
      method: 'GET', headers: { Accept: 'application/json' }, signal,
      redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    })])
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url) ||
        response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      void response.body?.cancel().catch(() => {})
      if (response.status === 429) throw new ProviderError('天气服务已限流，请稍后再试。')
      throw invalid()
    }
    const body = await boundedJson(response, 64 * 1024, signal)
    if (!record(body) || body.error) throw invalid()
    return body
  } catch (err) {
    ctx.signal.throwIfAborted()
    if (signal.aborted) throw new ProviderError('天气查询超时，请稍后再试。')
    if (err instanceof ProviderError) throw err
    throw new ProviderError('当前无法获取天气数据，请检查网络后重试。')
  } finally { signal.removeEventListener('abort', stop) }
}

type City = { city: string, countryCode?: string }
type Coordinates = { latitude: number, longitude: number }
type Location = Coordinates & { name?: string, region?: string, country?: string, countryCode?: string }
type Query = (City | Coordinates) & { day?: 'today'|'tomorrow'|'both' }
const cityFields = {
  city: { type: 'string', minLength: 2, maxLength: 72, description: '只填城市或地名，例如佛山、Berlin。可用逗号补充省州。' },
  countryCode: { type: 'string', pattern: '^[A-Za-z]{2}$', description: '可选的两位国家代码，例如 CN。' },
}
const coordinates = {
  latitude: { type: 'number', minimum: -90, maximum: 90 },
  longitude: { type: 'number', minimum: -180, maximum: 180 },
}
const day = { type: 'string', enum: ['today','tomorrow','both'], description: '当地今天、明天或两天，默认两天。' }
const forecastSchema = {
  ...schema({ ...cityFields, ...coordinates, day }, []),
  oneOf: [schema({ ...cityFields, day }, ['city']), schema({ ...coordinates, day }, ['latitude','longitude'])],
}

function numeric(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw invalid()
  return value
}
function place(value: unknown) {
  if (typeof value !== 'string' || value.length > 96 ||
      !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'’()·-]*$/u.test(value) || sanitizeText(value).status !== 'complete') throw invalid()
  return value
}
async function search(args: City, ctx: Context) {
  const name = args.city.trim().replaceAll('，', ',')
  if (name.length < 2 || !/^\p{L}[\p{L}\p{M} .,'’·-]*$/u.test(name) || name.split(',').length > 2 ||
      /(?:\.\.|[a-z]\.[a-z]{2,}(?:$|[ ,]))/i.test(name) || sanitizeText(name).status !== 'complete') {
    throw new ProviderError('请只填写城市名称，不要包含网址、账号或其他内容。')
  }
  const countryCode = args.countryCode?.toUpperCase()
  return get(ctx, 'search', { name, count: '5', format: 'json', language: 'zh', ...(countryCode && { countryCode }) },
    data => locations(data, countryCode))
}

function locations(data: Record<string, unknown>, countryCode?: string) {
  if (data.results === undefined) return []
  if (!Array.isArray(data.results) || data.results.length > 5) throw invalid()
  return data.results.map((item): Location => {
    if (!record(item)) throw invalid()
    const code = item.country_code
    if ((code !== undefined && (typeof code !== 'string' || !/^[A-Z]{2}$/.test(code))) ||
        (countryCode && code !== countryCode)) throw invalid()
    return {
      name: place(item.name), latitude: numeric(item.latitude, -90, 90), longitude: numeric(item.longitude, -180, 180),
      ...(item.admin1 !== undefined && { region: place(item.admin1) }),
      ...(item.country !== undefined && { country: place(item.country) }),
      ...(code && { countryCode: code }),
    }
  })
}
function label(item: Location) {
  const title = [...new Set([item.country, item.region, item.name].filter(Boolean))].join(' · ')
  return title + '（纬度 ' + item.latitude + '，经度 ' + item.longitude + '）'
}
const cities = tool<City>('city_search', '按城市名查询最多五个候选地的经纬度，适合区分重名城市。' + usage,
  schema(cityFields, ['city']), async (input, ctx) => {
    const locations = await search(input, ctx)
    return { text: (locations.map(label).join('\n') || '没有找到匹配的地名。') + '\n' + geoCredit,
      data: { locations, attribution: geoCredit, endpoint: urls.search } }
  }, true)

// WMO interpretation from https://open-meteo.com/en/docs#weathervariables
const codes: Record<number, string> = {
  0:'晴',1:'大部晴朗',2:'局部多云',3:'阴',45:'雾',48:'雾凇',51:'小毛毛雨',53:'中等毛毛雨',55:'强毛毛雨',
  56:'轻微冻毛毛雨',57:'强冻毛毛雨',61:'小雨',63:'中雨',65:'大雨',66:'轻微冻雨',67:'强冻雨',
  71:'小雪',73:'中雪',75:'大雪',77:'米雪',80:'小阵雨',81:'中等阵雨',82:'强阵雨',85:'小阵雪',86:'强阵雪',
  95:'雷暴',96:'雷暴伴小冰雹',97:'强雷暴',99:'雷暴伴大冰雹',
}
function conditions(value: unknown) {
  const weatherCode = numeric(value, 0, 99)
  if (!Number.isInteger(weatherCode) || !codes[weatherCode]) throw invalid()
  return { weatherCode, condition: codes[weatherCode] }
}
function observations(data: Record<string, unknown>) {
  const { timezone, current, daily } = data
  if (typeof timezone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]{1,79}$/.test(timezone) ||
      !record(current) || !record(daily) || typeof current.time !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(current.time)) throw invalid()
  const now = { time: current.time, temperatureC: numeric(current.temperature_2m, -150, 100),
    windKmh: numeric(current.wind_speed_10m, 0, 800), ...conditions(current.weather_code) }
  const today = isoDay(now.time.slice(0, 10))
  const days = [0,1].map(i => {
    const read = (field: string) => {
      const array = daily[field]
      if (!Array.isArray(array) || array.length !== 2) throw invalid()
      return array[i]
    }
    const date = read('time')
    if (typeof date !== 'string' || isoDay(date) !== today + i * 86400000) throw invalid()
    const minC = numeric(read('temperature_2m_min'), -150, 100)
    const maxC = numeric(read('temperature_2m_max'), minC, 100)
    const chance = read('precipitation_probability_max')
    return { date, minC, maxC, precipitationProbabilityMax: chance === null ? null : numeric(chance, 0, 100),
      ...conditions(read('weather_code')) }
  })
  return { timezone, now, days }
}

function forecast(model: 'forecast' | 'gfs') {
  const global = model === 'forecast'
  const name = modelName(model)
  return tool<Query>(global ? 'weather_forecast' : 'gfs_forecast',
    name + '，按城市名或经纬度查询当前天气和当地今明两日预报。重名地点可用国家代码或经纬度指定。' + usage,
    forecastSchema, async (args, ctx) => {
      const byCity = 'city' in args
      const location = byCity ? (await search(args, ctx))[0] : { latitude: args.latitude, longitude: args.longitude }
      if (!location) throw new ProviderError('没有找到匹配的地名，请补充国家代码或使用经纬度。')
      const { timezone, now, days } = await get(ctx, model, {
        latitude: String(location.latitude), longitude: String(location.longitude), timezone: 'auto', forecast_days: '2',
        current: 'temperature_2m,weather_code,wind_speed_10m',
        daily: 'weather_code,temperature_2m_min,temperature_2m_max,precipitation_probability_max',
      }, observations)
      const daily = args.day === 'tomorrow' ? days.slice(1) : args.day === 'today' ? days.slice(0, 1) : days
      const credit = forecastCredit(model, byCity)
      const lines = [
        label(location) + ' · ' + timezone + ' · ' + name,
        '当前 ' + now.time.replace('T', ' ') + '（模型估算）' + now.condition + '，' + now.temperatureC + ' °C，风速 ' + now.windKmh + ' km/h。',
        ...daily.map(d => d.date + ' ' + d.condition + '，' + d.minC + ' 至 ' + d.maxC + ' °C，最高降水概率' +
          (d.precipitationProbabilityMax === null ? '暂无数据' : ' ' + d.precipitationProbabilityMax + '%') + '。'),
        credit.attribution,
      ]
      return { text: lines.join('\n'), data: { location, timezone, current: now, daily, ...credit } }
    }, true)
}

export const weatherProviders = [
  provider({ id: 'open-meteo', name: 'Open-Meteo 天气预报', source: 'https://open-meteo.com/en/docs',
    description: '自动选择区域天气模型，支持城市检索、经纬度查询、当前天气和今明两日预报。',
    permission, keywords: [...keywords,'城市','地名','查天气','自动选模'], note: usage }, [cities, forecast('forecast')]),
  provider({ id: 'open-meteo-gfs', name: 'NOAA GFS 天气预报', source: 'https://open-meteo.com/en/docs/gfs-api',
    description: '通过 Open-Meteo 查询 NOAA GFS 预报，北美可结合 RRFS。可按城市或经纬度与自动选模结果对照。',
    permission, keywords: [...keywords,'NOAA','GFS','RRFS','北美'], note: usage }, [forecast('gfs')]),
]
