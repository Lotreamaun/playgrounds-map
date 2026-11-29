import { useMemo } from 'react'
import { CaretRight, Plus } from '@phosphor-icons/react'
import { useEvents } from '../hooks/useEvents'
import { formatEventWhen } from '../utils/events'
import { EVENT_FORMAT_LABELS } from '../utils/labels'

interface CourtEventsProps {
  courtId: number
  onOpenEvent: (eventId: number) => void
  onCreateEvent: () => void
}

function formatLabel(format: string): string {
  return EVENT_FORMAT_LABELS[format] ?? format
}

/** Ближайшие игры площадки: приоритетный блок сразу после заголовка карточки. */
function CourtEvents({ courtId, onOpenEvent, onCreateEvent }: CourtEventsProps) {
  const { status, events, retry } = useEvents()
  // Backend отдаёт предстоящие игры, отсортированные по starts_at.
  const courtEvents = useMemo(() => events.filter((e) => e.court_id === courtId), [events, courtId])
  const now = new Date()

  if (status === 'loading' && courtEvents.length === 0) {
    return (
      <section className="court-events" aria-label="Игры на площадке" aria-busy="true">
        <p className="court-events__state">Загрузка игр…</p>
      </section>
    )
  }

  if (status === 'error') {
    return (
      <section className="court-events" aria-label="Игры на площадке">
        <p className="court-events__state">Не удалось загрузить игры</p>
        <button type="button" className="btn btn-secondary" onClick={retry}>
          Повторить
        </button>
      </section>
    )
  }

  const nearest = courtEvents[0]
  const rest = courtEvents.slice(1)

  return (
    <section className="court-events" aria-label="Игры на площадке">
      {nearest != null ? (
        <>
          <button type="button" className="court-events__nearest" onClick={() => onOpenEvent(nearest.id)}>
            <span className="court-events__nearest-top">
              <span className="court-events__when">{formatEventWhen(nearest.starts_at, nearest.time_zone, now)}</span>
              <span className="court-events__format">{formatLabel(nearest.format)}</span>
            </span>
            <span className="court-events__count">
              Идут {nearest.participant_count} из {nearest.target_players}
            </span>
            <span className="event-progress" aria-hidden="true">
              <span style={{ width: `${Math.min(100, (nearest.participant_count / nearest.target_players) * 100)}%` }} />
            </span>
            <span className="court-events__open">
              Подробнее и записаться
              <CaretRight size={14} aria-hidden="true" />
            </span>
          </button>
          {rest.length > 0 && (
            <ul className="court-events__rest">
              {rest.map((event) => (
                <li key={event.id}>
                  <button type="button" className="court-events__row" onClick={() => onOpenEvent(event.id)}>
                    <span>{formatEventWhen(event.starts_at, event.time_zone, now)}</span>
                    <span className="court-events__format">{formatLabel(event.format)}</span>
                    <span className="court-events__row-count">
                      {event.participant_count} из {event.target_players}
                    </span>
                    <CaretRight size={14} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className="court-events__state">Игр пока нет</p>
      )}
      <button
        type="button"
        className={`btn ${nearest != null ? 'btn-secondary' : 'btn-primary'} court-events__create`}
        onClick={onCreateEvent}
      >
        <Plus size={16} weight="bold" aria-hidden="true" />
        Создать игру
      </button>
    </section>
  )
}

export default CourtEvents