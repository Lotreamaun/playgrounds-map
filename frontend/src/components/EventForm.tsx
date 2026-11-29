import { useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowLeft, Minus, Plus } from '@phosphor-icons/react'
import type { Court } from '../services/api'
import { createEvent, eventErrorText, getEvent, updateEvent } from '../services/eventsApi'
import type { EventDetail, EventFormat } from '../services/eventsApi'
import { clearVisitorSession, ensureVisitorSession, useVisitor } from '../hooks/useEvents'
import { EVENT_TIME_ZONE, eventLocalParts, localDateTimeToUtc, zonedDateString } from '../utils/events'
import OptionGroup from './OptionGroup'
import type { Option } from './OptionGroup'

interface EventFormProps {
  courtId: number
  court: Court | null
  /** null — создание; иначе редактирование существующей игры. */
  eventId: number | null
  onSaved: (detail: EventDetail) => void
  onCancel: () => void
}

const FORMAT_OPTIONS: Option[] = [
  { value: '3x3', label: '3×3' },
  { value: '5x5', label: '5×5' },
  { value: 'free', label: 'Свободная' },
]
const COMMENT_LIMIT = 500
const COMMENT_COUNTER_FROM = 450
const MIN_PLAYERS = 2
const MAX_PLAYERS = 100

function EventForm({ courtId, court, eventId, onSaved, onCancel }: EventFormProps) {
  const uid = useId()
  const visitor = useVisitor()
  const [date, setDate] = useState(() => zonedDateString(new Date(), EVENT_TIME_ZONE))
  const [time, setTime] = useState('19:00')
  const [format, setFormat] = useState<EventFormat>('5x5')
  const [target, setTarget] = useState(10)
  const [comment, setComment] = useState('')
  const [nickname, setNickname] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [locked, setLocked] = useState(false)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>(eventId == null ? 'ready' : 'loading')
  const [attempt, setAttempt] = useState(0)

  // Редактирование: предзаполнение из детали; блокировка при других участниках/начале/отмене.
  useEffect(() => {
    if (eventId == null) return
    let cancelled = false
    getEvent(eventId).then(
      (detail) => {
        if (cancelled) return
        const parts = eventLocalParts(detail.starts_at, detail.time_zone)
        if (parts != null) {
          setDate(parts.date)
          setTime(parts.time)
        }
        setFormat((['3x3', '5x5', 'free'].includes(detail.format) ? detail.format : '5x5') as EventFormat)
        setTarget(detail.target_players)
        setComment(detail.comment ?? '')
        setLocked(
          detail.participant_count > 1 || detail.status !== 'scheduled' || Date.parse(detail.starts_at) <= Date.now(),
        )
        setLoadState('ready')
      },
      () => {
        if (!cancelled) setLoadState('error')
      },
    )
    return () => {
      cancelled = true
    }
  }, [eventId, attempt])

  const needNickname = eventId == null && visitor.status !== 'loading' && visitor.nickname == null

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setMessage(null)

    if (date === '' || time === '') {
      setMessage('Укажите дату и время.')
      return
    }
    const startsAt = localDateTimeToUtc(date, time, EVENT_TIME_ZONE)
    if (startsAt == null || startsAt <= Date.now()) {
      setMessage('Игра должна начинаться в будущем.')
      return
    }
    const nick = nickname.trim()
    if (needNickname && (nick === '' || nick.length > 40)) {
      setMessage('Ник должен быть от 1 до 40 символов.')
      return
    }

    const trimmedComment = comment.trim()
    const payloadComment = trimmedComment === '' ? null : trimmedComment
    setSubmitting(true)
    try {
      let saved: EventDetail
      if (eventId == null) {
        // Backend атомарно записывает организатора первым участником.
        if (visitor.nickname == null) await ensureVisitorSession(nick)
        saved = await createEvent(courtId, { date, time, format, target_players: target, comment: payloadComment })
      } else {
        saved = await updateEvent(eventId, { date, time, format, target_players: target, comment: payloadComment })
      }
      onSaved(saved)
    } catch (err) {
      const code = (err as { status?: number }).status
      if (code === 401) clearVisitorSession()
      if (code === 409 && ((err as { detail?: string }).detail ?? '').includes('other participants')) setLocked(true)
      // Введённые значения сохраняются: состояние формы не сбрасывается.
      setMessage(eventErrorText(err))
    } finally {
      setSubmitting(false)
    }
  }

  const fieldsDisabled = locked || loadState !== 'ready'

  return (
    <form className="court-form event-form" onSubmit={handleSubmit}>
      <header className="court-form__header">
        <button type="button" className="icon-btn" aria-label="Закрыть форму" onClick={onCancel} disabled={submitting}>
          <ArrowLeft size={22} aria-hidden="true" />
        </button>
        <h2 className="court-form__title">{eventId == null ? 'Новая игра' : 'Изменить игру'}</h2>
      </header>

      <div className="court-form__body">
        <p className="event-form__court">{court?.name ?? `Площадка #${courtId}`}</p>

        {loadState === 'error' && (
          <div className="event-card__state" role="alert">
            <p className="event-card__state-title">Не удалось загрузить игру</p>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setLoadState('loading')
                setAttempt((n) => n + 1)
              }}
            >
              Повторить
            </button>
          </div>
        )}

        {locked && (
          <p className="court-form__message" role="alert">
            Изменения недоступны: игра уже началась, отменена или в ней есть другие участники. Отмените игру и создайте
            новую.
          </p>
        )}

        <fieldset className="event-form__fields" disabled={fieldsDisabled}>
          <div className="event-form__grid">
            <div className="court-form__field">
              <label className="form-label" htmlFor={`${uid}-date`}>
                Дата
              </label>
              <input id={`${uid}-date`} type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
            </div>
            <div className="court-form__field">
              <label className="form-label" htmlFor={`${uid}-time`}>
                Время
              </label>
              <input id={`${uid}-time`} type="time" value={time} onChange={(e) => setTime(e.target.value)} required />
            </div>
          </div>

          <OptionGroup
            id={`${uid}-format`}
            label="Формат"
            variant="segmented"
            options={FORMAT_OPTIONS}
            value={format}
            onChange={(value) => setFormat(value as EventFormat)}
          />

          <div className="court-form__field">
            <span className="form-label" id={`${uid}-target-label`}>
              Сколько нужно игроков
            </span>
            <div className="event-form__stepper" role="group" aria-labelledby={`${uid}-target-label`}>
              <button
                type="button"
                className="icon-btn"
                aria-label="Меньше игроков"
                onClick={() => setTarget((t) => Math.max(MIN_PLAYERS, t - 1))}
                disabled={target <= MIN_PLAYERS}
              >
                <Minus size={18} aria-hidden="true" />
              </button>
              <strong aria-live="polite">{target}</strong>
              <button
                type="button"
                className="icon-btn"
                aria-label="Больше игроков"
                onClick={() => setTarget((t) => Math.min(MAX_PLAYERS, t + 1))}
                disabled={target >= MAX_PLAYERS}
              >
                <Plus size={18} aria-hidden="true" />
              </button>
            </div>
            <p className="event-form__note">Целевой состав, не лимит: записаться можно и после его набора.</p>
          </div>

          <div className="court-form__field">
            <label className="form-label" htmlFor={`${uid}-comment`}>
              Комментарий (необязательно)
            </label>
            <textarea
              id={`${uid}-comment`}
              rows={3}
              maxLength={COMMENT_LIMIT}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="Уровень, мяч, где встретиться…"
            />
            {comment.length >= COMMENT_COUNTER_FROM && (
              <span className="court-form__counter">
                {comment.length}/{COMMENT_LIMIT}
              </span>
            )}
          </div>

          {needNickname && (
            <div className="court-form__field">
              <label className="form-label" htmlFor={`${uid}-nickname`}>
                Ваш ник
              </label>
              <input
                id={`${uid}-nickname`}
                type="text"
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                maxLength={40}
                placeholder="Например, Алекс"
                autoComplete="nickname"
              />
              <p className="event-form__note">
                Управление записью будет доступно в этом браузере; очистка cookie создаст новую личность.
              </p>
            </div>
          )}
        </fieldset>

        {eventId == null && (
          <p className="event-form__note">Организатор автоматически попадает в список участников.</p>
        )}

        {message != null && (
          <p className="court-form__message" role="alert">
            {message}
          </p>
        )}
      </div>

      <footer className="court-form__actions">
        <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={submitting}>
          Отмена
        </button>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={submitting || fieldsDisabled || visitor.status === 'loading'}
        >
          {submitting
            ? eventId == null
              ? 'Создание…'
              : 'Сохранение…'
            : eventId == null
              ? 'Создать игру'
              : 'Сохранить'}
        </button>
      </footer>
    </form>
  )
}

export default EventForm