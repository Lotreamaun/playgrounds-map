/**
 * Dependency-free проверки чистой логики событий (запуск: npm run check:events).
 * Компилируется установленным tsc в CJS во временный каталог и выполняется node.
 */
import assert from 'node:assert/strict'
import {
  courtsWithEventToday,
  eventLocalParts,
  formatEventWhen,
  localDateTimeToUtc,
  zonedDateString,
} from '../src/utils/events'
import { activeFilterCount, applyFilters, EMPTY_FILTERS } from '../src/utils/filters'
import type { Court } from '../src/services/api'
import type { EventSummary } from '../src/services/eventsApi'

const TZ = 'Asia/Tbilisi'

function summary(partial: Partial<EventSummary> & { court_id: number; starts_at: string }): EventSummary {
  return {
    id: partial.court_id,
    time_zone: TZ,
    format: '5x5',
    target_players: 10,
    participant_count: 1,
    status: 'scheduled',
    ...partial,
  }
}

// 15:00Z = 19:00 в Тбилиси.
const now = new Date('2026-11-29T15:00:00Z')
const events = [
  summary({ court_id: 1, starts_at: '2026-11-29T15:30:00Z' }), // сегодня 19:30, будущая
  summary({ court_id: 2, starts_at: '2026-11-29T14:00:00Z' }), // сегодня 18:00, уже началась
  summary({ court_id: 3, starts_at: '2026-11-30T14:30:00Z' }), // завтра
  summary({ court_id: 4, starts_at: '2026-11-29T16:00:00Z', status: 'cancelled' }),
]
assert.deepEqual([...courtsWithEventToday(events, now)], [1])

// Граница суток: 20:30Z = 00:30 следующего дня в Тбилиси.
const afterMidnight = new Date('2026-11-29T20:30:00Z')
assert.equal(zonedDateString(afterMidnight, TZ), '2026-11-30')
const boundaryEvents = [
  summary({ court_id: 5, starts_at: '2026-11-29T21:00:00Z' }), // 30 ноября 01:00 локально
  summary({ court_id: 6, starts_at: '2026-11-29T19:00:00Z' }), // 29 ноября 23:00, уже началась
]
assert.deepEqual([...courtsWithEventToday(boundaryEvents, afterMidnight)], [5])
assert.deepEqual([...courtsWithEventToday([], now)], [])

// Форматирование даты/времени в поясе события.
assert.equal(formatEventWhen('2026-11-29T15:30:00Z', TZ, now), 'Сегодня · 19:30')
assert.equal(formatEventWhen('2026-11-30T14:30:00Z', TZ, now), 'Завтра · 18:30')
assert.equal(formatEventWhen('2026-12-05T15:00:00Z', TZ, now), '5 декабря · 19:00')
assert.equal(formatEventWhen('2027-12-05T15:00:00Z', TZ, now), '5 декабря 2027 · 19:00')

// Локальные date/time -> UTC и обратно (Тбилиси UTC+4).
assert.equal(localDateTimeToUtc('2026-11-29', '19:00', TZ), Date.parse('2026-11-29T15:00:00Z'))
assert.equal(localDateTimeToUtc('2026-11-30', '00:30', TZ), Date.parse('2026-11-29T20:30:00Z'))
assert.equal(localDateTimeToUtc('', '19:00', TZ), null)
assert.deepEqual(eventLocalParts('2026-11-29T15:00:00Z', TZ), { date: '2026-11-29', time: '19:00' })

// Фильтр «Игра сегодня»: AND с остальными, сброс, недоступные данные не прячут площадки.
function court(id: number, has_lighting: boolean, surface: string): Court {
  return { id, has_lighting, surface, condition: 'good' } as Court
}
const courts = [court(1, true, 'asphalt'), court(2, false, 'asphalt'), court(3, true, 'wood')]
const eventToday = new Set([1, 3])
const filters = { ...EMPTY_FILTERS, lit: true, eventToday: true, surfaces: ['asphalt'] }
assert.deepEqual(applyFilters(courts, filters, eventToday).map((c) => c.id), [1])
assert.equal(activeFilterCount(filters), 3)
assert.deepEqual(applyFilters(courts, EMPTY_FILTERS, eventToday).map((c) => c.id), [1, 2, 3])
assert.equal(activeFilterCount(EMPTY_FILTERS), 0)
// Игры недоступны (null): условие eventToday игнорируется, ложного пустого списка нет.
assert.deepEqual(
  applyFilters(courts, { ...EMPTY_FILTERS, eventToday: true }, null).map((c) => c.id),
  [1, 2, 3],
)

console.log('check:events — all assertions passed')