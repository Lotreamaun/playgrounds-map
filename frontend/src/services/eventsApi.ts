import type { components } from '../types/court'
import { BASE_URL } from './api'

export type EventSummary = components['schemas']['EventSummary']
export type EventDetail = components['schemas']['EventDetail']
export type EventCreate = components['schemas']['EventCreate']
export type EventUpdate = components['schemas']['EventUpdate']
export type EventFormat = EventCreate['format']

const CSRF_COOKIE = 'visitor_csrf'
const CSRF_HEADER = 'x-csrf-token'

/** Читаемый CSRF-cookie backend; сессионный cookie HttpOnly и браузеру недоступен. */
function csrfToken(): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${CSRF_COOKIE}=([^;]*)`))
  return match != null ? decodeURIComponent(match[1]) : null
}

interface ApiError extends Error {
  status?: number
  detail?: string
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET') {
    const token = csrfToken()
    if (token != null) headers[CSRF_HEADER] = token
  }

  let res: Response
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers,
      // Браузерная сессия живёт в cookie; include работает и для cross-origin dev API.
      credentials: 'include',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new Error('network failure')
  }

  if (!res.ok) {
    let detail = ''
    try {
      const payload = (await res.json()) as { detail?: unknown }
      if (typeof payload.detail === 'string') detail = payload.detail
      else if (Array.isArray(payload.detail)) detail = payload.detail.map((e: { msg: string }) => e.msg).join('; ')
    } catch {
      // non-JSON error body — keep default message
    }
    const error: ApiError = new Error(detail || `${method} ${path} failed: ${res.status}`)
    error.status = res.status
    error.detail = detail
    throw error
  }
  return res.json() as Promise<T>
}

export function getUpcomingEvents(): Promise<EventSummary[]> {
  return request<EventSummary[]>('/events')
}

export function getEvent(id: number): Promise<EventDetail> {
  return request<EventDetail>(`/events/${id}`)
}

export function createEvent(courtId: number, payload: EventCreate): Promise<EventDetail> {
  return request<EventDetail>(`/courts/${courtId}/events`, 'POST', payload)
}

export function updateEvent(id: number, payload: EventUpdate): Promise<EventDetail> {
  return request<EventDetail>(`/events/${id}`, 'PATCH', payload)
}

export function cancelEvent(id: number): Promise<EventDetail> {
  return request<EventDetail>(`/events/${id}/cancel`, 'POST')
}

export function joinEvent(id: number): Promise<EventDetail> {
  return request<EventDetail>(`/events/${id}/participation`, 'PUT')
}

export function leaveEvent(id: number): Promise<EventDetail> {
  return request<EventDetail>(`/events/${id}/participation`, 'DELETE')
}

export function getVisitorNickname(): Promise<string | null> {
  return request<components['schemas']['VisitorPublic']>('/visitor/session').then((r) => r.nickname ?? null)
}

export function createVisitorSession(nickname: string): Promise<string> {
  return request<components['schemas']['VisitorPublic']>('/visitor/session', 'POST', { nickname }).then(
    (r) => r.nickname ?? nickname,
  )
}

/** Понятная русская ошибка по статусу/detail backend; введённые данные сохраняет вызывающий компонент. */
export function eventErrorText(err: unknown): string {
  const { status, detail = '' } = (err ?? {}) as ApiError
  switch (status) {
    case 401:
      return 'Сессия истекла. Введите ник ещё раз.'
    case 403:
      return detail.includes('organizer')
        ? 'Только организатор может управлять этой игрой.'
        : 'Действие не подтверждено. Обновите страницу и попробуйте снова.'
    case 404:
      return 'Игра не найдена.'
    case 409:
      if (detail.includes('already started')) return 'Игра уже началась.'
      if (detail.includes('cancelled')) return 'Игра отменена.'
      if (detail.includes('other participants')) return 'В игре есть другие участники. Отмените её и создайте новую.'
      if (detail.includes('cannot leave')) return 'Организатор не может выйти из своей игры — отмените её.'
      return 'Действие недоступно для этой игры.'
    case 422:
      if (detail.includes('future')) return 'Игра должна начинаться в будущем.'
      if (detail.includes('nickname')) return 'Ник должен быть от 1 до 40 символов.'
      if (detail.includes('comment')) return 'Комментарий — не длиннее 500 символов.'
      return 'Проверьте поля формы.'
    case 429:
      return 'Слишком много действий. Подождите немного и попробуйте снова.'
    default:
      return 'Не удалось связаться с сервером. Проверьте интернет и попробуйте ещё раз.'
  }
}