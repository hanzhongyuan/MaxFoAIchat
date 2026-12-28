import { isoDay, provider, ProviderError, schema, tool } from './provider-kit.ts'

const local = '仅在本机计算，不联网，不读取账号、聊天或文件。'
const clock = tool<{ timezone: string, at?: string }>('world_time',
  '查询指定 IANA 时区的当前时间，也可将一个 UTC 时刻换算到当地时间。', schema({
    timezone: { type: 'string', minLength: 3, maxLength: 80, description: '例如 Asia/Shanghai、America/New_York 或 UTC' },
    at: { type: 'string', maxLength: 20, description: '可选的 UTC 时刻，例如 2026-01-01T08:00:00Z',
      pattern: '^\\d{4}-\\d\\d-\\d\\dT(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?Z$' },
  }, ['timezone']), ({ timezone, at }) => {
    if (at) isoDay(at.slice(0, 10))
    const instant = at ? new Date(at) : new Date()
    if (!/^(?:UTC|GMT|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,3})$/.test(timezone)) throw new ProviderError('请指定 IANA 时区。')
    let format
    try {
      format = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23',
        hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset',
      })
    } catch { throw new ProviderError('时区无效，请使用 Asia/Shanghai 等 IANA 时区名称。') }
    const p = Object.fromEntries(format.formatToParts(instant).map(part => [part.type, part.value]))
    const localTime = p.year.padStart(4, '0') + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second
    const offset = p.timeZoneName === 'GMT' ? '+00:00' : p.timeZoneName.slice(3)
    return { text: timezone + ' 当地时间为 ' + localTime.replace('T', ' ') + '（UTC' + offset + '）。',
      data: { timezone, utc: instant.toISOString(), localTime, offset } }
  })

// Factors are relative to the first unit of each dimension. Temperatures use an affine transform.
const groups: Record<string, Record<string, number>> = {
  长度: { m: 1, mm: 0.001, cm: 0.01, km: 1000, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344 },
  面积: { m2: 1, cm2: 0.0001, km2: 1e6, ha: 1e4, ft2: 0.3048 ** 2 },
  质量: { kg: 1, mg: 1e-6, g: 0.001, t: 1000, lb: 0.45359237, oz: 0.45359237 / 16 },
  体积: { L: 1, mL: 0.001, m3: 1000, cm3: 0.001 },
  速度: { 'm/s': 1, 'km/h': 1 / 3.6, mph: 0.44704 },
  温度: { C: 1, F: 5 / 9, K: 1 },
  时长: { s: 1, ms: 0.001, min: 60, h: 3600, day: 86400 },
  存储容量: { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 },
}
const offsets: Record<string, number> = { F: 32, K: 273.15 }
const absoluteZero: Record<string, number> = { C: -273.15, F: -459.67, K: 0 }
const unit = { type: 'string', enum: Object.values(groups).flatMap(units => Object.keys(units)),
  description: '使用单位符号。C 为摄氏度，F 为华氏度，K 为开尔文，m2 为平方米，m3 为立方米。' }
const conversion = tool<{ value: number, from: string, to: string }>('convert_unit',
  '换算同类单位，支持长度、面积、体积、质量、速度、温度、时长及存储容量。', schema({
    value: { type: 'number', minimum: -1e15, maximum: 1e15 }, from: unit, to: unit,
  }), ({ value, from, to }) => {
    const group = Object.entries(groups).find(([, units]) => Object.hasOwn(units, from) && Object.hasOwn(units, to))
    if (!group) throw new ProviderError('只能在同类单位之间换算。')
    const [dimension, units] = group
    if (dimension === '温度' && value < absoluteZero[from]) throw new ProviderError('温度不能低于绝对零度。')
    const base = (value - (offsets[from] ?? 0)) * units[from]
    // Test the physical boundary in the input unit so -459.67 °F becomes exactly 0 K.
    const result = from === to ? value : value === absoluteZero[from] ? absoluteZero[to] :
      Number((base / units[to] + (offsets[to] ?? 0)).toPrecision(14))
    if (dimension !== '温度' && value !== 0 && result === 0) throw new ProviderError('换算结果低于数值精度。')
    return { text: value + ' ' + from + ' 换算为 ' + result + ' ' + to + '。', data: { value, from, to, dimension, result } }
  })

const day = 86_400_000
const date = { type: 'string', pattern: '^\\d{4}-\\d\\d-\\d\\d$', maxLength: 10, description: '公历日期 YYYY-MM-DD' }
function calendar(ms: number) {
  const d = new Date(ms)
  const year = d.getUTCFullYear()
  if (year < 1 || year > 9999) throw new ProviderError('结果超出公历年份 0001 至 9999。')
  const iso = d.toISOString().slice(0, 10)
  const weekday = '星期' + '日一二三四五六'[d.getUTCDay()]
  const dayOfYear = (ms - isoDay(iso.slice(0, 4) + '-01-01')) / day + 1
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  return { text: iso + ' 是' + weekday + '，当年第 ' + dayOfYear + ' 天。', data: { date: iso, weekday, dayOfYear, leapYear } }
}
const add = tool<{ date: string, days: number }>('date_add', '按自然日推算公历日期，负数表示往前推算。', schema({
  date, days: { type: 'integer', minimum: -3652058, maximum: 3652058 },
}), args => calendar(isoDay(args.date) + args.days * day))
const info = tool<{ date: string }>('calendar_info', '查询公历日期对应的星期、年内天数和是否为闰年。', schema({ date }),
  args => calendar(isoDay(args.date)))

export const localProviders = [
  provider({ id: 'world-clock', name: '世界时钟', description: '查当地时间，按指定日期换算时区和夏令时。',
    source: '本机时钟与 IANA 时区数据', permission: local, keywords: ['时钟','时间','时区','当地时间','几点','时差','夏令时','UTC','timezone','time'] }, [clock]),
  provider({ id: 'unit-converter', name: '单位换算', description: '换算长度、面积、体积、质量、速度、温度、时长和存储容量。',
    source: '内置单位换算表（SI、英美制与信息单位）', permission: local,
    note: '只能在同一类别内换算。支持的单位为' + Object.entries(groups)
      .map(([label, values]) => label + ' ' + Object.keys(values).join('、')).join('，') + '。',
    keywords: ['单位换算','单位转换','温度换算','华氏度','摄氏度','公里','英里','千克','磅','容量','unit','convert'] }, [conversion]),
  provider({ id: 'date-utils', name: '日期推算', description: '推算若干天前后的日期，查星期和闰年。',
    source: '本机公历计算', permission: local, keywords: ['日期','日历','星期','闰年','天后','天前','周几','calendar','date'] }, [add, info]),
]
