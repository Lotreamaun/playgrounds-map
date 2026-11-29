import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowLeft, Check, Clock, ShareNetwork, XCircle } from '@phosphor-icons/react'
import type { Court } from '../services/api'
import { cancelEvent, eventErrorText, getEvent, joinEvent, leaveEvent } from '../services/eventsApi'
import type { EventDetail } from '../services/eventsApi'
import {
  clearVisitorSession,
  ensureVisitorSession,
  refreshEvents,
  setVisitorNickname,
  useVisitor,
} from '../hooks/useEvents'
import { useEscape } from '../hooks/useEscape'
import { showToast } from '../hooks/useToast'
import { copyText } from '../utils/clipboard'
import { formatEventWhen } from '../utils/events'
import { EVENT_FORMAT_LABELS } from '../utils/labels'

interface EventCardProps {
  eventId: number
  /** Площадка игры для подписи «назад»; null, пока не определена (deep link). */
  court: Court | null
  onBack: () => void
  onClose: () => void
  onEdit: () => void
  onCourtResolved: (courtId: number) => void
}

type LoadStatus = 'loading' | 'ready' | 'error' | 'notfound'

function eventTitle(format: string): string {
  return format === 'free' ? 'Свободная игра' : `Баскетбол ${EVENT_FORMAT_LABELS[format] ?? format}`
}

function EventCard({ eventId, court, onBack, onClose, onEdit, onCourtResolved }: EventCardProps) {
  const nickId = useId()
  const visitor = useVisitor()
  const [detail, setDetail] = useState<EventDetail | null>(null)
  const [status, setStatus] = useState<LoadStatus>('loading')
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [joinOpen, setJoinOpen] = useState(false)
  const [nickname, setNickname] = useState('')
  const [confirmCancel, setConfirmCancel] = useState(false)
  const confirmationBackRef = useRef<HTMLButtonElement>(null)
  const cancelTriggerRef = useRef<HTMLButtonElement>(null)
  const latestRead = useRef(0)

  const closeConfirmation = () => {
    setConfirmCancel(false)
    requestAnimationFrame(() => cancelTriggerRef.current?.focus())
  }
  useEscape(confirmCancel, closeConfirmation)

  useEffect(() => {
    if (confirmCancel) confirmationBackRef.current?.focus()
  }, [confirmCancel])

  const load = useCallback((background = false) => {
    const read = ++latestRead.current
    getEvent(eventId).then(
      (loaded) => {
        if (read !== latestRead.current) return
        setDetail(loaded)
        setNowMs(Date.now())
        setStatus('ready')
        onCourtResolved(loaded.court_id)
      },
      (err) => {
        if (read !== latestRead.current) return
        if ((err as { status?: number }).status === 404) setStatus('notfound')
        else if (!background) setStatus('error')
      },
    )
  }, [eventId, onCourtResolved])

  useEffect(() => {
    load()
    return () => { latestRead.current += 1 }
  }, [load])

  useEffect(() => {
    if (busy || status !== 'ready') return
    const refreshDetail = () => load(true)
    window.addEventListener('focus', refreshDetail)
    return () => window.removeEventListener('focus', refreshDetail)
  }, [busy, load, status])

  const reload = useCallback(() => {
    setStatus('loading')
    load()
  }, [load])

  const applyDetail = useCallback((next: EventDetail) => {
    setDetail(next)
    setNowMs(Date.now())
    refreshEvents()
    if (next.viewer != null) setVisitorNickname(next.viewer.nickname)
  }, [])

  const runAction = async (action: () => Promise<EventDetail>, successToast?: string) => {
    latestRead.current += 1
    setBusy(true)
    setActionError(null)
    try {
      applyDetail(await action())
      if (successToast != null) showToast(successToast)
    } catch (err) {
      const code = (err as { status?: number }).status
      if (code === 401) clearVisitorSession()
      setActionError(eventErrorText(err))
      if (code === 409 || code === 404) {
        load(true)
        refreshEvents()
      }
    } finally {
      setBusy(false)
    }
  }

  const handleJoinClick = () => {
    if (visitor.nickname != null) {
      void runAction(() => joinEvent(eventId))
    } else {
      setJoinOpen(true)
    }
  }

  const handleJoinSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const nick = nickname.trim()
    if (nick === '' || nick.length > 40) {
      setActionError('Ник должен быть от 1 до 40 символов.')
      return
    }
    latestRead.current += 1
    setBusy(true)
    setActionError(null)
    try {
      await ensureVisitorSession(nick)
      applyDetail(await joinEvent(eventId))
      setJoinOpen(false)
    } catch (err) {
      const code = (err as { status?: number }).status
      if (code === 401) clearVisitorSession()
      setActionError(eventErrorText(err))
      if (code === 409 || code === 404) {
        load(true)
        refreshEvents()
      }
    } finally {
      setBusy(false)
    }
  }

  const handleShare = async () => {
    const url = `${location.origin}/?event=${eventId}`
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: detail != null ? eventTitle(detail.format) : 'Игра', url })
        return
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return
        // Any other failure falls through to copying the link.
      }
    }
    const ok = await copyText(url)
    showToast(ok ? 'Ссылка скопирована' : 'Не удалось скопировать')
  }

  useEffect(() => {
    if (detail == null || detail.status === 'cancelled') return
    const startsAt = Date.parse(detail.starts_at)
    if (startsAt <= nowMs) return
    const timer = window.setTimeout(() => setNowMs(Date.now()), Math.min(2_147_483_647, Math.max(0, startsAt - Date.now())))
    return () => window.clearTimeout(timer)
  }, [detail, nowMs])

  const cancelled = detail?.status === 'cancelled'
  const started = detail != null && Date.parse(detail.starts_at) <= nowMs
  const joinable = detail != null && !cancelled && !started
  const isOrganizer = detail?.viewer?.is_organizer === true
  const isJoined = detail?.viewer?.is_joined === true
  const editLocked = detail != null && detail.participant_count > 1
  const targetReached = detail != null && detail.participant_count >= detail.target_players

  return (
    <article className="event-card">
      <button type="button" className="btn btn-ghost event-card__back" onClick={onBack}>
        <ArrowLeft size={18} aria-hidden="true" />
        {court?.name ?? 'К площадке'}
      </button>

      {status === 'loading' && (
        <p className="event-card__state" aria-busy="true">
          Загрузка игры…
        </p>
      )}

      {status === 'notfound' && (
        <div className="event-card__state">
          <p className="event-card__state-title">Игра не найдена</p>
          <p className="event-card__hint">Возможно, ссылка устарела или площадка скрыта.</p>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Вернуться на карту
          </button>
        </div>
      )}

      {status === 'error' && (
        <div className="event-card__state" role="alert">
          <p className="event-card__state-title">Не удалось загрузить игру</p>
          <button type="button" className="btn btn-secondary" onClick={reload}>
            Повторить
          </button>
        </div>
      )}

      {status === 'ready' && detail != null && (
        <>
          <p className="event-card__kicker">{formatEventWhen(detail.starts_at, detail.time_zone, new Date(nowMs))}</p>
          <h1 className="event-card__title">{eventTitle(detail.format)}</h1>

          {cancelled && (
            <p className="event-card__banner event-card__banner--cancelled" role="status">
              <XCircle size={18} aria-hidden="true" />
              Игра отменена
            </p>
          )}
          {!cancelled && started && (
            <p className="event-card__banner" role="status">
              <Clock size={18} aria-hidden="true" />
              Уже началась
            </p>
          )}

          <p className="event-card__count">
            <strong>
              {detail.participant_count} из {detail.target_players}
            </strong>
            <span>
              {targetReached ? 'Состав набран' : `Ещё ${detail.target_players - detail.participant_count} до состава`}
            </span>
          </p>
          <span className="event-progress" aria-hidden="true">
            <span
              style={{ width: `${Math.min(100, (detail.participant_count / detail.target_players) * 100)}%` }}
            />
          </span>

          {detail.comment != null && detail.comment !== '' && (
            <p className="event-card__comment">{detail.comment}</p>
          )}

          <div className="event-card__participants">
            <h2 className="event-card__participants-title">Участники</h2>
            <ul className="event-card__people">
              {detail.participants.map((nick, index) => (
                <li key={`${nick}-${index}`} className="event-card__person">
                  {nick}
                </li>
              ))}
            </ul>
          </div>

          {isJoined && !isOrganizer && (
            <p className="event-card__joined">
              <Check size={16} weight="bold" aria-hidden="true" />
              Вы идёте
            </p>
          )}

          {actionError != null && (
            <p className="event-card__message" role="alert">
              {actionError}
            </p>
          )}

          {joinOpen && joinable && !isJoined && (
            <form className="event-card__join" onSubmit={handleJoinSubmit}>
              <label className="form-label" htmlFor={nickId}>
                Как вас записать? Ник
              </label>
              <input
                id={nickId}
                type="text"
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                maxLength={40}
                placeholder="Например, Алекс"
                autoComplete="nickname"
              />
              <p className="event-card__hint">
                Ник нужен один раз: управление записью будет доступно в этом браузере. Очистка cookie создаст новую
                личность.
              </p>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? 'Запись…' : 'Записаться'}
              </button>
            </form>
          )}

          {confirmCancel ? (
            <div className="event-card__confirm" role="alertdialog" aria-label="Подтверждение отмены игры">
              <p>Отменить игру? Участники не получат уведомление об отмене.</p>
              <div className="event-card__confirm-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  ref={confirmationBackRef}
                  onClick={closeConfirmation}
                  disabled={busy}
                >
                  Назад
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => {
                    setConfirmCancel(false)
                    void runAction(() => cancelEvent(eventId), 'Игра отменена')
                  }}
                  disabled={busy}
                >
                  {busy ? 'Отмена…' : 'Отменить игру'}
                </button>
              </div>
            </div>
          ) : (
            <div className="event-card__actions">
              {isOrganizer && !cancelled ? (
                <>
                  {!started && (
                    <button type="button" className="btn btn-secondary" onClick={onEdit} disabled={busy || editLocked}>
                      Изменить
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost event-card__cancel"
                    ref={cancelTriggerRef}
                    onClick={() => {
                      setActionError(null)
                      setConfirmCancel(true)
                    }}
                    disabled={busy}
                  >
                    Отменить игру
                  </button>
                </>
              ) : joinable && !isJoined && !joinOpen ? (
                <button
                  type="button"
                  className="btn btn-primary event-card__primary"
                  onClick={handleJoinClick}
                  disabled={busy || visitor.status === 'loading'}
                >
                  {busy ? 'Запись…' : 'Иду'}
                </button>
              ) : joinable && isJoined && !isOrganizer ? (
                <button
                  type="button"
                  className="btn btn-secondary event-card__primary"
                  onClick={() => void runAction(() => leaveEvent(eventId), 'Запись отменена')}
                  disabled={busy}
                >
                  {busy ? 'Отмена…' : 'Не смогу'}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-secondary event-card__share"
                aria-label="Поделиться игрой"
                onClick={handleShare}
              >
                <ShareNetwork size={20} aria-hidden="true" />
              </button>
            </div>
          )}

          {isOrganizer && editLocked && !cancelled && !started && (
            <p className="event-card__hint">
              Изменения недоступны: в игре есть другие участники. Отмените игру и создайте новую.
            </p>
          )}
        </>
      )}
    </article>
  )
}

export default EventCard