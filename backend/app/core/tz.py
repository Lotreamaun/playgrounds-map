"""Время событий: сейчас в UTC и интерпретация даты/времени по Asia/Tbilisi.

SQLite возвращает наивные значения — они всегда записаны в UTC, поэтому
as_utc нормализует их перед сравнением с aware-значениями.
"""

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from app.models.events import TIME_ZONE_NAME

TIME_ZONE = ZoneInfo(TIME_ZONE_NAME)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)
