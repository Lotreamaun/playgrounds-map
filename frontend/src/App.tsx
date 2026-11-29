import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft } from '@phosphor-icons/react'
import MapView from './components/MapView'
import CourtForm from './components/CourtForm'
import CourtList from './components/CourtList'
import CourtCard from './components/CourtCard'
import EventCard from './components/EventCard'
import EventForm from './components/EventForm'
import CardSheet from './components/CardSheet'
import FullScreenLayer from './components/FullScreenLayer'
import SearchScreen from './components/SearchScreen'
import SearchField from './components/SearchField'
import SidePanel from './components/SidePanel'
import FilterButton from './components/FilterButton'
import FilterPanel from './components/FilterPanel'
import Toast from './components/Toast'
import AdminApp from './components/admin/AdminApp'
import type { Coordinates } from './components/CourtForm'
import type { Court } from './services/api'
import type { EventDetail } from './services/eventsApi'
import { useMediaQuery } from './hooks/useMediaQuery'
import { useCourts } from './hooks/useCourts'
import { refreshEvents, useEvents } from './hooks/useEvents'
import { useGeolocation, requestGeolocation } from './hooks/useGeolocation'
import { useCourtUrl } from './hooks/useCourtUrl'
import { useEventUrl } from './hooks/useEventUrl'
import { useEscape } from './hooks/useEscape'
import { showToast } from './hooks/useToast'
import { distanceHaversine } from './utils/distance'
import { courtsWithEventToday } from './utils/events'
import { filterCourts, sortCourts } from './utils/search'
import { activeFilterCount, applyFilters, availableSurfaces, EMPTY_FILTERS } from './utils/filters'
import type { CourtFilters } from './utils/filters'

type Ui =
  | { kind: 'browse' }
  | { kind: 'search' }
  | { kind: 'card'; courtId: number }
  | { kind: 'event'; eventId: number; courtId: number | null }
  | { kind: 'eventForm'; courtId: number; eventId: number | null }
  | { kind: 'form'; picking: boolean }

const BROWSE: Ui = { kind: 'browse' }

/** Закрытая админка живёт на том же SPA: /admin и /admin?court=… */
function isAdminPath(): boolean {
  return window.location.pathname === '/admin' || window.location.pathname === '/admin/'
}

function App() {
  if (isAdminPath()) {
    return <AdminApp />
  }
  return <MapApp />
}

function MapApp() {
  const isMobile = useMediaQuery('(max-width: 767px)')
  const { status, courts, retry, add, byId } = useCourts()
  const events = useEvents()
  const geo = useGeolocation()
  const position = geo.position

  const [ui, setUi] = useState<Ui>(BROWSE)
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [pick, setPick] = useState<Coordinates | null>(null)
  const [sheetHeight, setSheetHeight] = useState(0)
  const [filters, setFilters] = useState<CourtFilters>(EMPTY_FILTERS)
  const [filtersOpen, setFiltersOpen] = useState(false)

  const pickRef = useRef(pick)
  const addSessionRef = useRef(0)
  useEffect(() => {
    pickRef.current = pick
  })

  // Distances are computed once per (courts, position) and shared by list and card.
  const distances = useMemo<ReadonlyMap<number, number> | null>(() => {
    if (position == null) return null
    const map = new Map<number, number>()
    for (const c of courts) {
      if (c.id != null) map.set(c.id, distanceHaversine(position.lat, position.lon, c.latitude, c.longitude))
    }
    return map
  }, [courts, position])

  // Один производный набор для маркеров и фильтра; null — игры загружаются/недоступны.
  const eventTodayCourts = useMemo(
    () => (events.status === 'ready' ? courtsWithEventToday(events.events, new Date()) : null),
    [events.events, events.status],
  )

  if (events.status === 'error' && filters.eventToday) {
    setFilters({ ...filters, eventToday: false })
  }

  const filteredCourts = useMemo(
    () => applyFilters(courts, filters, eventTodayCourts),
    [courts, filters, eventTodayCourts],
  )
  const surfaces = useMemo(() => availableSurfaces(courts), [courts])
  const filterCount = activeFilterCount(filters)
  const filtersActive = filterCount > 0
  const toggleFilters = useCallback(() => setFiltersOpen((open) => !open), [])
  const closeFilters = useCallback(() => setFiltersOpen(false), [])
  // Opening a card or the form closes the filters: on desktop the panel would otherwise sit above the card.
  const [filtersUiKind, setFiltersUiKind] = useState(ui.kind)
  if (filtersUiKind !== ui.kind) {
    setFiltersUiKind(ui.kind)
    if (filtersOpen && ui.kind !== 'browse' && ui.kind !== 'search') setFiltersOpen(false)
  }
  const resetFilters = useCallback(() => setFilters(EMPTY_FILTERS), [])
  const sortedCourts = useMemo(() => sortCourts(filteredCourts, position), [filteredCourts, position])
  const visibleCourts = useMemo(() => filterCourts(sortedCourts, deferredQuery), [sortedCourts, deferredQuery])

  const cardCourt: Court | null = ui.kind === 'card' ? (byId(ui.courtId) ?? null) : null
  const eventCourt: Court | null =
    ui.kind === 'event' && ui.courtId != null ? (byId(ui.courtId) ?? null) : null
  // The open card's (or event's) court always stays on the map, even if it fails the filters.
  const selectedCourt = cardCourt ?? eventCourt
  const mapCourts = useMemo(
    () => (selectedCourt != null && !filteredCourts.includes(selectedCourt) ? [...filteredCourts, selectedCourt] : filteredCourts),
    [filteredCourts, selectedCourt],
  )
  const addMode = ui.kind === 'form'
  const picking = ui.kind === 'form' && ui.picking

  const selectCourt = useCallback((id: number) => setUi({ kind: 'card', courtId: id }), [])
  const closeCard = useCallback(() => setUi((u) => (u.kind === 'card' ? BROWSE : u)), [])
  const openEvent = useCallback(
    (eventId: number, courtId: number | null) => setUi({ kind: 'event', eventId, courtId }),
    [],
  )
  const openEventDeepLink = useCallback((eventId: number) => openEvent(eventId, null), [openEvent])
  const closeEvent = useCallback(() => setUi((u) => (u.kind === 'event' ? BROWSE : u)), [])
  const backFromEvent = useCallback(
    () =>
      setUi((u) => {
        if (u.kind !== 'event') return u
        // Если список площадок недоступен, возвращаться некуда — сразу на карту.
        return u.courtId != null && byId(u.courtId) != null ? { kind: 'card', courtId: u.courtId } : BROWSE
      }),
    [byId],
  )
  const resolveEventCourt = useCallback(
    (courtId: number) => setUi((u) => (u.kind === 'event' && u.courtId == null ? { ...u, courtId } : u)),
    [],
  )
  const openEventForm = useCallback((courtId: number) => setUi({ kind: 'eventForm', courtId, eventId: null }), [])
  const editEvent = useCallback(
    (courtId: number, eventId: number) => setUi({ kind: 'eventForm', courtId, eventId }),
    [],
  )
  const cancelEventForm = useCallback(
    () =>
      setUi((u) => {
        if (u.kind !== 'eventForm') return u
        return u.eventId != null
          ? { kind: 'event', eventId: u.eventId, courtId: u.courtId }
          : { kind: 'card', courtId: u.courtId }
      }),
    [],
  )
  const handleEventSaved = useCallback(
    (detail: EventDetail) => {
      const created = ui.kind === 'eventForm' && ui.eventId == null
      setUi({ kind: 'event', eventId: detail.id, courtId: detail.court_id })
      refreshEvents()
      showToast(created ? 'Игра создана' : 'Игра обновлена')
    },
    [ui],
  )
  const openSearch = useCallback(() => setUi({ kind: 'search' }), [])
  const closeSearch = useCallback(() => setUi((u) => (u.kind === 'search' ? BROWSE : u)), [])

  useCourtUrl({
    selectedId: ui.kind === 'card' ? ui.courtId : null,
    ready: status === 'ready',
    exists: useCallback((id: number) => byId(id) != null, [byId]),
    onOpen: selectCourt,
  })
  useEventUrl({
    selectedId: ui.kind === 'event' ? ui.eventId : null,
    onOpen: openEventDeepLink,
  })

  const startAdd = useCallback(() => {
    const session = ++addSessionRef.current
    setPick(null)
    setUi({ kind: 'form', picking: false })
    // Shared location: reuse a known fix right away, otherwise ask once in the background.
    const known = position
    if (known != null) {
      setPick({ latitude: known.lat, longitude: known.lon })
      return
    }
    void requestGeolocation().then((state) => {
      if (session !== addSessionRef.current || pickRef.current != null || state.position == null) return
      setPick({ latitude: state.position.lat, longitude: state.position.lon })
    })
  }, [position])

  const cancelAdd = useCallback(() => {
    addSessionRef.current += 1
    setPick(null)
    setUi((u) => (u.kind === 'form' ? BROWSE : u))
  }, [])

  const handleMapClick = useCallback((latitude: number, longitude: number) => {
    addSessionRef.current += 1
    setPick({ latitude, longitude })
    setUi((u) => (u.kind === 'form' ? { kind: 'form', picking: false } : u))
  }, [])

  const handlePickOnMap = useCallback(() => setUi({ kind: 'form', picking: true }), [])

  const handleCreated = useCallback(
    (court: Court) => {
      add(court)
      addSessionRef.current += 1
      setPick(null)
      setUi(court.id != null ? { kind: 'card', courtId: court.id } : BROWSE)
      showToast('Площадка добавлена')
    },
    [add],
  )

  const handleEmptyTap = useCallback(() => {
    if (isMobile) {
      closeCard()
      closeEvent()
    }
  }, [isMobile, closeCard, closeEvent])

  const handleQueryChange = useCallback(
    (value: string) => {
      setQuery(value)
      // Typing on desktop while a card is shown goes back to the results list.
      closeCard()
      closeEvent()
    },
    [closeCard, closeEvent],
  )

  useEscape(!isMobile && (ui.kind === 'card' || ui.kind === 'event'), ui.kind === 'card' ? closeCard : backFromEvent)

  const locating = pick == null && geo.status === 'locating'
  const locationFailed = pick == null && (geo.status === 'denied' || geo.status === 'unavailable')

  const listProps = {
    courts: visibleCourts,
    totalCount: courts.length,
    status,
    distances,
    onSelect: selectCourt,
    onRetry: retry,
    onAdd: startAdd,
    filtersActive,
    onResetFilters: resetFilters,
  }

  const filterButton = (variant: 'floating' | 'inline') => (
    <FilterButton count={filterCount} expanded={filtersOpen} onClick={toggleFilters} variant={variant} />
  )

  const filterPanel = (variant: 'sheet' | 'dropdown') => (
    <FilterPanel
      variant={variant}
      filters={filters}
      surfaces={surfaces}
      matchCount={filteredCourts.length}
      onChange={setFilters}
      onReset={resetFilters}
      onClose={closeFilters}
      eventsStatus={events.status}
      onRetryEvents={events.retry}
    />
  )

  const form = (
    <CourtForm
      coordinates={pick}
      locating={locating}
      locationFailed={locationFailed}
      onPickOnMap={isMobile ? handlePickOnMap : undefined}
      onCreated={handleCreated}
      onCancel={cancelAdd}
    />
  )

  const eventCard =
    ui.kind === 'event' ? (
      <EventCard
        eventId={ui.eventId}
        court={eventCourt}
        onBack={backFromEvent}
        onClose={closeEvent}
        onEdit={() => {
          if (ui.courtId != null) editEvent(ui.courtId, ui.eventId)
        }}
        onCourtResolved={resolveEventCourt}
      />
    ) : null

  const eventForm =
    ui.kind === 'eventForm' ? (
      <EventForm
        courtId={ui.courtId}
        court={byId(ui.courtId) ?? null}
        eventId={ui.eventId}
        onSaved={handleEventSaved}
        onCancel={cancelEventForm}
      />
    ) : null

  const toastBottom = isMobile
    ? selectedCourt != null
      ? `${sheetHeight + 16}px`
      : 'calc(env(safe-area-inset-bottom, 0px) + 72px)'
    : '32px'

  return (
    <>
      <div className="app-shell">
        {!isMobile && (
          <SidePanel
            query={query}
            onQueryChange={handleQueryChange}
            onAdd={startAdd}
            filterButton={filterButton('inline')}
            filterPanel={filtersOpen ? filterPanel('dropdown') : null}
          >
            {/* Kept mounted (hidden) while a card or form is shown, so scroll position persists. */}
            <div
              className="side-panel__pane side-panel__list"
              hidden={ui.kind !== 'browse' && ui.kind !== 'search'}
            >
              <CourtList {...listProps} />
            </div>

            {cardCourt != null && (
              <div key={cardCourt.id} className="side-panel__pane side-panel__card">
                <button type="button" className="btn btn-ghost side-panel__back" onClick={closeCard}>
                  <ArrowLeft size={18} aria-hidden="true" />К списку
                </button>
                <CourtCard
                  court={cardCourt}
                  layout="panel"
                  distanceKm={cardCourt.id != null ? (distances?.get(cardCourt.id) ?? null) : null}
                  onOpenEvent={(eventId) => openEvent(eventId, cardCourt.id ?? null)}
                  onCreateEvent={() => {
                    if (cardCourt.id != null) openEventForm(cardCourt.id)
                  }}
                />
              </div>
            )}

            {eventCard != null && (
              <div key={`event-${ui.kind === 'event' ? ui.eventId : 0}`} className="side-panel__pane side-panel__card">
                {eventCard}
              </div>
            )}

            {eventForm != null && <div className="side-panel__pane side-panel__form">{eventForm}</div>}

            {ui.kind === 'form' && <div className="side-panel__pane side-panel__form">{form}</div>}
          </SidePanel>
        )}

        <MapView
          courts={mapCourts}
          position={position}
          selectedCourt={selectedCourt}
          eventTodayCourts={eventTodayCourts}
          addMode={addMode}
          pick={pick}
          isMobile={isMobile}
          sheetHeight={sheetHeight}
          controlsHidden={isMobile && (selectedCourt != null || picking)}
          onMapClick={handleMapClick}
          onSelectCourt={selectCourt}
          onEmptyTap={handleEmptyTap}
          onAdd={startAdd}
        />
      </div>

      {isMobile && (
        <>
          {!picking && ui.kind !== 'form' && ui.kind !== 'eventForm' && (
            <div className="mobile-search">
              <SearchField
                variant="float"
                mode="trigger"
                value={query}
                onChange={setQuery}
                onTrigger={openSearch}
              />
              {filterButton('floating')}
            </div>
          )}

          {ui.kind === 'search' && (
            <SearchScreen query={query} onQueryChange={setQuery} onBack={closeSearch}
              list={listProps}
              filterButton={filterButton('inline')}
            />
          )}

          {filtersOpen && filterPanel('sheet')}

          {(cardCourt != null || ui.kind === 'event') && (
            <CardSheet
              label={ui.kind === 'event' ? 'Карточка игры' : 'Карточка площадки'}
              resetKey={ui.kind === 'event' ? `event-${ui.eventId}` : (cardCourt?.id ?? 0)}
              onClose={ui.kind === 'event' ? closeEvent : closeCard}
              onHeightChange={setSheetHeight}
            >
              {ui.kind === 'event'
                ? eventCard
                : cardCourt != null
                  ? (
                      <CourtCard
                        court={cardCourt}
                        layout="sheet"
                        distanceKm={cardCourt.id != null ? (distances?.get(cardCourt.id) ?? null) : null}
                        onOpenEvent={(eventId) => openEvent(eventId, cardCourt.id ?? null)}
                        onCreateEvent={() => {
                          if (cardCourt.id != null) openEventForm(cardCourt.id)
                        }}
                      />
                    )
                  : null}
            </CardSheet>
          )}

          {eventForm != null && (
            <FullScreenLayer
              label={ui.kind === 'eventForm' && ui.eventId != null ? 'Изменить игру' : 'Новая игра'}
              onClose={cancelEventForm}
            >
              {eventForm}
            </FullScreenLayer>
          )}

          {/* Stays mounted while picking a point: keeps the form's input and its history entry. */}
          {ui.kind === 'form' && (
            <FullScreenLayer label="Добавить площадку" onClose={cancelAdd} hidden={picking}>
              {form}
            </FullScreenLayer>
          )}

          {picking && (
            <div className="pick-hint">
              <p className="pick-hint__text">Нажмите на карту, чтобы выбрать точку</p>
              <button type="button" className="btn btn-secondary pick-hint__cancel" onClick={cancelAdd}>
                Отмена
              </button>
            </div>
          )}
        </>
      )}

      <Toast bottom={toastBottom} />
    </>
  )
}

export default App