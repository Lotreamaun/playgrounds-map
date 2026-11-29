"""Браузерная идентичность и события на площадках (change add-court-events).

Токены сессий хранятся только SHA-256-хешами; публичные ответы строятся
по снимку ника участника и не раскрывают visitor_id (design.md, решение 1).
"""

from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import UniqueConstraint
from sqlmodel import Field, SQLModel

EVENT_STATUS_SCHEDULED = "scheduled"
EVENT_STATUS_CANCELLED = "cancelled"

MAX_EVENT_COMMENT_LENGTH = 500

# shortcut: один город; при появлении второго timezone станет данными площадки.
TIME_ZONE_NAME = "Asia/Tbilisi"


class VisitorSession(SQLModel, table=True):
    __tablename__ = "visitor_sessions"

    id: Optional[int] = Field(default=None, primary_key=True)
    # Только SHA-256 хеши; сами токены живут в cookie браузера.
    token_hash: str = Field(unique=True)
    csrf_hash: str
    nickname: str
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    expires_at: datetime


class CourtEvent(SQLModel, table=True):
    __tablename__ = "court_events"

    id: Optional[int] = Field(default=None, primary_key=True)
    court_id: int = Field(foreign_key="courts.id", index=True)
    organizer_id: int = Field(foreign_key="visitor_sessions.id")
    # Момент начала в UTC; дата/время вводятся по Asia/Tbilisi (design.md, решение 4).
    starts_at: datetime = Field(index=True)
    # '3x3' | '5x5' | 'free'
    format: str
    # Целевой состав, не лимит: участников может быть больше.
    target_players: int
    comment: Optional[str] = None
    # 'scheduled' | 'cancelled'
    status: str = Field(default=EVENT_STATUS_SCHEDULED, index=True)
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


class EventParticipant(SQLModel, table=True):
    __tablename__ = "event_participants"
    # Идемпотентность записи: повторные и конкурентные запросы той же
    # сессии не создают второго участника.
    __table_args__ = (UniqueConstraint("event_id", "visitor_id", name="uq_event_participant"),)

    id: Optional[int] = Field(default=None, primary_key=True)
    event_id: int = Field(foreign_key="court_events.id")
    visitor_id: int = Field(foreign_key="visitor_sessions.id")
    # Снимок ника на момент записи; публичный ответ строится по нему.
    nickname: str
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
