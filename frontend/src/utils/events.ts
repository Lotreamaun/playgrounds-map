import type { EventSummary } from '../services/eventsApi'

/** Один город MVP; совпадает с TIME_ZONE_NAME backend (design.md, решение 4). */
export const EVENT_TIME_ZONE = 'Asia/Tbilisi'

interface ZoneFormatters {
  ymd: Intl.DateTimeFormat
  time: Intl.DateTimeFormat
  dayMonth: Intl.DateTimeFormat
  dayMonthYear: Intl.DateTimeFormat
  offset: Intl.DateTimeFormat
}

const formatterCache = new Map<string, ZoneFormatters>()

function formatters(timeZone: string): ZoneFormatters {
  let cached = formatterCache.get(timeZone)
  if (cached == null) {
    cached = {
      ymd: new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }),
      time: new Intl.DateTimeFormat('ru', { timeZone, hour: '2-digit', minute: '2-digit' }),
      dayMonth: new Intl.DateTimeFormat('ru', { timeZone, day: 'numeric', month: 'long' }),
      dayMonthYear: new Intl.DateTimeFormat('ru', { timeZone, day: 'numeric', month: 'long', year: 'numeric' }),
      offset: new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }),
    }
    formatterCache.set(timeZone, cached)
  }
  return cached
}

/** Локальная дата YYYY-MM-DD в поясе события. */
export function zonedDateString(date: Date, timeZone: string): string {
  return formatters(timeZone).ymd.format(date)
}

function localDateParts(date: Date, timeZone: string): { date: string; time: string } {
  const f = formatters(timeZone)
  return { date: f.ymd.format(date), time: f.time.format(date) }
}

/** Площадки с неотменённой игрой, которая начнётся в будущем сегодня (Asia/Tbilisi). */
export function courtsWithEventToday(events: readonly EventSummary[], now: Date): Set<number> {
  const courtIds = new Set<number>()
  const todayByZone = new Map<string, string>()
  for (const event of events) {
    if (event.status !== 'scheduled') continue
    const startsAt = Date.parse(event.starts_at)
    if (Number.isNaN(startsAt) || startsAt <= now.getTime()) continue
    let today = todayByZone.get(event.time_zone)
    if (today == null) {
      today = zonedDateString(now, event.time_zone)
      todayByZone.set(event.time_zone, today)
    }
    if (zonedDateString(new Date(startsAt), event.time_zone) === today) courtIds.add(event.court_id)
  }
  return courtIds
}

/** «Сегодня · 19:00», «Завтра · 18:30» или «5 декабря · 19:00» в поясе события. */
export function formatEventWhen(startsAt: string, timeZone: string, now: Date): string {
  const start = new Date(startsAt)
  if (Number.isNaN(start.getTime())) return ''
  const f = formatters(timeZone)
  const day = f.ymd.format(start)
  const today = f.ymd.format(now)
  // Полдень UTC как якорь: локальная «завтра» верна при любом смещении пояса.
  const [y, m, d] = today.split('-').map(Number)
  const tomorrow = f.ymd.format(new Date(Date.UTC(y, m - 1, d + 1, 12)))
  const time = f.time.format(start)
  if (day === today) return `Сегодня · ${time}`
  if (day === tomorrow) return `Завтра · ${time}`
  const date = (day.slice(0, 4) === today.slice(0, 4) ? f.dayMonth : f.dayMonthYear)
    .format(start)
    .replace(/\s*г\.$/, '')
  return `${date} · ${time}`
}

/** Локальные date/time игры для предзаполнения формы редактирования. */
export function eventLocalParts(startsAt: string, timeZone: string): { date: string; time: string } | null {
  const start = new Date(startsAt)
  if (Number.isNaN(start.getTime())) return null
  return localDateParts(start, timeZone)
}

function zoneOffsetMs(date: Date, timeZone: string): number {
  const name = formatters(timeZone).offset.formatToParts(date).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT'
  const match = name.match(/GMT([+-])(\d{2}):?(\d{2})?/)
  if (match == null) return 0
  const sign = match[1] === '-' ? -1 : 1
  return sign * (Number(match[2]) * 60 + Number(match[3] ?? '0')) * 60_000
}

/** Момент UTC из локальных date/time (валидация «только будущее» на клиенте). */
export function localDateTimeToUtc(date: string, time: string, timeZone: string): number | null {
  const guess = Date.parse(`${date}T${time}:00Z`)
  if (Number.isNaN(guess)) return null
  return guess - zoneOffsetMs(new Date(guess), timeZone)
}