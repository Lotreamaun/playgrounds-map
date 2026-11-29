import { useSyncExternalStore } from 'react'
import { createVisitorSession, getUpcomingEvents, getVisitorNickname } from '../services/eventsApi'
import type { EventSummary } from '../services/eventsApi'
import { EVENT_TIME_ZONE, localDateTimeToUtc, zonedDateString } from '../utils/events'

export type EventsStatus = 'loading' | 'ready' | 'error'

interface EventsState {
  status: EventsStatus
  events: EventSummary[]
}

let state: EventsState = { status: 'loading', events: [] }
let started = false
let loading = false
let refreshPending = false
let clockTimer: number | undefined
const listeners = new Set<() => void>()

function setState(next: EventsState) {
  state = next
  listeners.forEach((l) => l())
}

function scheduleClock() {
  window.clearTimeout(clockTimer)
  if (state.events.length === 0) return
  const now = new Date()
  const nextDate = new Date(`${zonedDateString(now, EVENT_TIME_ZONE)}T00:00:00Z`)
  nextDate.setUTCDate(nextDate.getUTCDate() + 1)
  const midnight = localDateTimeToUtc(nextDate.toISOString().slice(0, 10), '00:00', EVENT_TIME_ZONE)
  const nextStart = Date.parse(state.events[0].starts_at)
  const next = midnight == null ? nextStart : Math.min(midnight, nextStart)
  clockTimer = window.setTimeout(() => {
    const now = Date.now()
    setState({ ...state, events: state.events.filter((event) => Date.parse(event.starts_at) > now) })
    scheduleClock()
  }, Math.max(0, next - now.getTime()))
}

function load() {
  if (loading) {
    refreshPending = true
    return
  }
  loading = true
  if (state.status !== 'ready') setState({ status: 'loading', events: state.events })
  getUpcomingEvents().then(
    (events) => {
      loading = false
      setState({ status: 'ready', events: events.filter((event) => Date.parse(event.starts_at) > Date.now()) })
      scheduleClock()
    },
    (err) => {
      loading = false
      console.error('Failed to fetch events:', err)
      setState({ status: 'error', events: state.events })
    },
  ).finally(() => {
    if (!refreshPending) return
    refreshPending = false
    load()
  })
}

/** Обновление после собственных действий и при возврате во вкладку. */
export function refreshEvents() {
  if (started) load()
}

export function retryEvents() {
  if (loading) return
  started = true
  load()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!started) {
    started = true
    window.addEventListener('focus', refreshEvents)
    // Defer so state is not updated during subscribe.
    queueMicrotask(load)
  }
  return () => {
    listeners.delete(listener)
  }
}

const getSnapshot = () => state

export function useEvents() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return { ...snapshot, retry: retryEvents, refresh: refreshEvents }
}

/* Браузерная сессия посетителя: ник читается один раз, создаётся только первым действием. */

interface VisitorState {
  status: 'loading' | 'ready' | 'error'
  nickname: string | null
}

let visitorState: VisitorState = { status: 'loading', nickname: null }
let visitorStarted = false
const visitorListeners = new Set<() => void>()

function setVisitorState(next: VisitorState) {
  visitorState = next
  visitorListeners.forEach((l) => l())
}

export function setVisitorNickname(nickname: string) {
  setVisitorState({ status: 'ready', nickname })
}

/** 401 от сервера: сессия истекла, первое действие снова запросит ник. */
export function clearVisitorSession() {
  setVisitorState({ status: 'ready', nickname: null })
}

export async function ensureVisitorSession(nickname: string): Promise<string> {
  const created = await createVisitorSession(nickname)
  setVisitorNickname(created)
  return created
}

function subscribeVisitor(listener: () => void): () => void {
  visitorListeners.add(listener)
  if (!visitorStarted) {
    visitorStarted = true
    queueMicrotask(() => {
      getVisitorNickname().then(
        (nickname) => setVisitorState({ status: 'ready', nickname }),
        (err) => {
          console.error('Failed to fetch visitor session:', err)
          setVisitorState({ status: 'error', nickname: null })
        },
      )
    })
  }
  return () => {
    visitorListeners.delete(listener)
  }
}

const getVisitorSnapshot = () => visitorState

export function useVisitor() {
  return useSyncExternalStore(subscribeVisitor, getVisitorSnapshot, getVisitorSnapshot)
}