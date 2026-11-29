"""События на площадках: публичный API создания, участия и отмены (add-court-events).

M (target_players) — целевой состав, не лимит: N может его превышать.
Дата/время вводятся по Asia/Tbilisi и хранятся в UTC (design.md, решение 4).
"""

# Аннотации dt.date/dt.time обязательны: поля называются date/time, и ленивые
# аннотации Python 3.14 иначе подхватят одноимённые default-значения класса.
import datetime as dt
from datetime import datetime, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, text
from sqlmodel import Session, select

from app.core.config import get_settings
from app.core.database import get_session
from app.core.rate_limit import SlidingWindowLimiter, client_ip
from app.core.tz import TIME_ZONE, TIME_ZONE_NAME, as_utc, utc_now
from app.models.court import Court
from app.models.events import (
    EVENT_STATUS_CANCELLED,
    EVENT_STATUS_SCHEDULED,
    MAX_EVENT_COMMENT_LENGTH,
    CourtEvent,
    EventParticipant,
)
from app.services import visitor_service
from app.services.visitor_service import require_visitor

router = APIRouter(tags=["events"])

settings = get_settings()

# Публичные лимиты по IP (5 созданий и 30 изменений участия за 10 минут) —
# повторное использование существующего limiter и Retry-After.
event_creation_limiter = SlidingWindowLimiter(
    max_events=settings.EVENT_MAX_PER_WINDOW,
    window_seconds=settings.EVENT_WINDOW_SECONDS,
)
participation_limiter = SlidingWindowLimiter(
    max_events=settings.PARTICIPATION_MAX_PER_WINDOW,
    window_seconds=settings.PARTICIPATION_WINDOW_SECONDS,
)

EventFormat = Literal["3x3", "5x5", "free"]


class EventCreate(BaseModel):
    date: dt.date
    time: dt.time
    format: EventFormat
    target_players: int = Field(ge=2, le=100)
    comment: Optional[str] = None


class EventUpdate(BaseModel):
    date: Optional[dt.date] = None
    time: Optional[dt.time] = None
    format: Optional[EventFormat] = None
    target_players: Optional[int] = Field(default=None, ge=2, le=100)
    comment: Optional[str] = None


class EventSummary(BaseModel):
    id: int
    court_id: int
    starts_at: datetime
    time_zone: str
    format: str
    target_players: int
    participant_count: int
    status: str


class EventViewer(BaseModel):
    nickname: str
    is_joined: bool
    is_organizer: bool


class EventDetail(BaseModel):
    id: int
    court_id: int
    starts_at: datetime
    time_zone: str
    format: str
    target_players: int
    comment: Optional[str] = None
    status: str
    participant_count: int
    participants: list[str]
    viewer: Optional[EventViewer] = None


def _starts_at_utc(day: dt.date, at: dt.time) -> datetime:
    local = datetime.combine(day, at, tzinfo=TIME_ZONE)
    starts_at = local.astimezone(timezone.utc)
    if starts_at <= utc_now():
        raise HTTPException(status_code=422, detail="event must start in the future")
    return starts_at


def _clean_comment(raw: Optional[str]) -> Optional[str]:
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    if len(cleaned) > MAX_EVENT_COMMENT_LENGTH:
        raise HTTPException(
            status_code=422,
            detail=f"comment must be at most {MAX_EVENT_COMMENT_LENGTH} characters",
        )
    return cleaned


def _visible_event(db: Session, event_id: int) -> CourtEvent:
    """Игра скрытой/несуществующей площадки публично не существует."""
    event = db.get(CourtEvent, event_id)
    if event is None:
        raise HTTPException(status_code=404, detail="event not found")
    court = db.get(Court, event.court_id)
    if court is None or court.is_hidden:
        raise HTTPException(status_code=404, detail="event not found")
    return event


def _participants(db: Session, event_id: int) -> list[EventParticipant]:
    return db.exec(
        select(EventParticipant)
        .where(EventParticipant.event_id == event_id)
        .order_by(EventParticipant.id)
    ).all()


def _detail(db: Session, request: Request, event: CourtEvent) -> EventDetail:
    """Публичная карточка: снимки ников + состояние текущего посетителя."""
    participants = _participants(db, event.id)  # type: ignore[arg-type]
    viewer: Optional[EventViewer] = None
    visitor = visitor_service.current_visitor(request, db)
    if visitor is not None:
        viewer = EventViewer(
            nickname=visitor.nickname,
            is_joined=any(p.visitor_id == visitor.id for p in participants),
            is_organizer=event.organizer_id == visitor.id,
        )
    return EventDetail(
        id=event.id,  # type: ignore[arg-type]
        court_id=event.court_id,
        starts_at=as_utc(event.starts_at),
        time_zone=TIME_ZONE_NAME,
        format=event.format,
        target_players=event.target_players,
        comment=event.comment,
        status=event.status,
        participant_count=len(participants),
        participants=[p.nickname for p in participants],
        viewer=viewer,
    )


def _ensure_joinable(event: CourtEvent) -> None:
    if event.status == EVENT_STATUS_CANCELLED:
        raise HTTPException(status_code=409, detail="event is cancelled")
    if as_utc(event.starts_at) <= utc_now():
        raise HTTPException(status_code=409, detail="event has already started")


def _existing_participant(db: Session, event_id: int, visitor_id: int) -> Optional[EventParticipant]:
    return db.exec(
        select(EventParticipant).where(
            EventParticipant.event_id == event_id,
            EventParticipant.visitor_id == visitor_id,
        )
    ).first()


def _rate_limit(limiter: SlidingWindowLimiter, ip: str) -> None:
    if not limiter.allow(ip):
        raise HTTPException(
            status_code=429,
            detail="too many requests from this address, try again later",
            headers={"Retry-After": str(limiter.retry_after(ip))},
        )


@router.get("/events", response_model=list[EventSummary])
def list_upcoming_events(db: Session = Depends(get_session)) -> list[EventSummary]:
    """Только предстоящие игры видимых площадок, без участников и комментариев."""
    rows = db.exec(
        select(CourtEvent)
        .join(Court, Court.id == CourtEvent.court_id)
        .where(
            Court.is_hidden == False,  # noqa: E712 — SQL-выражение
            CourtEvent.status == EVENT_STATUS_SCHEDULED,
            CourtEvent.starts_at > utc_now(),
        )
        .order_by(CourtEvent.starts_at, CourtEvent.id)
    ).all()
    counts = {
        row[0]: row[1]
        for row in db.exec(
            select(EventParticipant.event_id, func.count()).group_by(EventParticipant.event_id)
        ).all()
    }
    return [
        EventSummary(
            id=event.id,  # type: ignore[arg-type]
            court_id=event.court_id,
            starts_at=as_utc(event.starts_at),
            time_zone=TIME_ZONE_NAME,
            format=event.format,
            target_players=event.target_players,
            participant_count=counts.get(event.id, 0),  # type: ignore[arg-type]
            status=event.status,
        )
        for event in rows
    ]


@router.get("/events/{event_id}", response_model=EventDetail)
def get_event(event_id: int, request: Request, db: Session = Depends(get_session)) -> EventDetail:
    # Начавшиеся и отменённые игры остаются доступны по прямой ссылке.
    return _detail(db, request, _visible_event(db, event_id))


@router.post("/courts/{court_id}/events", status_code=201, response_model=EventDetail)
def create_event(
    court_id: int,
    payload: EventCreate,
    request: Request,
    response: Response,
    db: Session = Depends(get_session),
) -> EventDetail:
    visitor = require_visitor(request, db)
    _rate_limit(
        event_creation_limiter,
        client_ip(request, trust_proxy=settings.TRUST_PROXY_HEADERS),
    )

    court = db.get(Court, court_id)
    if court is None or court.is_hidden:
        raise HTTPException(status_code=404, detail="court not found")

    event = CourtEvent(
        court_id=court_id,
        organizer_id=visitor.id,  # type: ignore[arg-type]
        starts_at=_starts_at_utc(payload.date, payload.time),
        format=payload.format,
        target_players=payload.target_players,
        comment=_clean_comment(payload.comment),
    )
    db.add(event)
    db.flush()  # id игры нужен участнику; обе записи — одна транзакция
    db.add(
        EventParticipant(
            event_id=event.id,  # type: ignore[arg-type]
            visitor_id=visitor.id,  # type: ignore[arg-type]
            nickname=visitor.nickname,
        )
    )
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    return _detail(db, request, event)


def _lock_event_write(db: Session) -> None:
    # SQLite must serialize the event checks with the following write, including a concurrent RSVP.
    if db.get_bind().dialect.name == "sqlite":
        db.exec(text("BEGIN IMMEDIATE"))


@router.patch("/events/{event_id}", response_model=EventDetail)
def update_event(
    event_id: int,
    payload: EventUpdate,
    request: Request,
    db: Session = Depends(get_session),
) -> EventDetail:
    visitor = require_visitor(request, db)
    _lock_event_write(db)
    event = _visible_event(db, event_id)
    if event.organizer_id != visitor.id:
        raise HTTPException(status_code=403, detail="only the organizer can edit this event")
    if event.status == EVENT_STATUS_CANCELLED:
        raise HTTPException(status_code=409, detail="event is cancelled; create a new event instead")
    if as_utc(event.starts_at) <= utc_now():
        raise HTTPException(status_code=409, detail="event has already started")
    # Редактирование открыто, только пока организатор — единственный участник.
    if any(p.visitor_id != event.organizer_id for p in _participants(db, event_id)):
        raise HTTPException(
            status_code=409,
            detail="event has other participants; cancel it and create a new one",
        )

    changed = payload.model_fields_set
    if "date" in changed or "time" in changed:
        # Не указанное из date/time берётся из текущего локального времени игры.
        old_local = as_utc(event.starts_at).astimezone(TIME_ZONE)
        day = payload.date if payload.date is not None else old_local.date()
        at = payload.time if payload.time is not None else old_local.time()
        event.starts_at = _starts_at_utc(day, at)
    if payload.format is not None:
        event.format = payload.format
    if payload.target_players is not None:
        event.target_players = payload.target_players
    if "comment" in changed:
        event.comment = _clean_comment(payload.comment)
    event.updated_at = utc_now()
    db.add(event)
    db.commit()
    return _detail(db, request, event)


@router.post("/events/{event_id}/cancel", response_model=EventDetail)
def cancel_event(
    event_id: int,
    request: Request,
    db: Session = Depends(get_session),
) -> EventDetail:
    visitor = require_visitor(request, db)
    _lock_event_write(db)
    event = _visible_event(db, event_id)
    if event.organizer_id != visitor.id:
        raise HTTPException(status_code=403, detail="only the organizer can cancel this event")
    if event.status != EVENT_STATUS_CANCELLED:
        event.status = EVENT_STATUS_CANCELLED
        event.updated_at = utc_now()
        db.add(event)
        db.commit()
    return _detail(db, request, event)  # повторная отмена идемпотентна


@router.put("/events/{event_id}/participation", response_model=EventDetail)
def join_event(
    event_id: int,
    request: Request,
    db: Session = Depends(get_session),
) -> EventDetail:
    visitor = require_visitor(request, db)
    _rate_limit(
        participation_limiter,
        client_ip(request, trust_proxy=settings.TRUST_PROXY_HEADERS),
    )
    _lock_event_write(db)
    event = _visible_event(db, event_id)
    _ensure_joinable(event)

    if _existing_participant(db, event_id, visitor.id) is None:  # type: ignore[arg-type]
        db.add(
            EventParticipant(
                event_id=event_id,
                visitor_id=visitor.id,  # type: ignore[arg-type]
                nickname=visitor.nickname,
            )
        )
        db.commit()
    return _detail(db, request, event)


@router.delete("/events/{event_id}/participation", response_model=EventDetail)
def leave_event(
    event_id: int,
    request: Request,
    db: Session = Depends(get_session),
) -> EventDetail:
    visitor = require_visitor(request, db)
    _rate_limit(
        participation_limiter,
        client_ip(request, trust_proxy=settings.TRUST_PROXY_HEADERS),
    )
    _lock_event_write(db)
    event = _visible_event(db, event_id)
    _ensure_joinable(event)

    existing = _existing_participant(db, event_id, visitor.id)  # type: ignore[arg-type]
    if existing is None:
        return _detail(db, request, event)  # отмена своей записи идемпотентна
    if event.organizer_id == visitor.id:
        # Организатор не выходит из своей игры — он может её отменить.
        raise HTTPException(
            status_code=409,
            detail="the organizer cannot leave their own event; cancel the event instead",
        )
    db.delete(existing)
    db.commit()
    return _detail(db, request, event)
