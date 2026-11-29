"""Браузерная сессия посетителя: непрозрачные токены и SHA-256 хеши в БД.

Сессия не зависит от настроек админки: токены случайные, в БД хранятся
только их хеши, срок ограничен полем expires_at (design.md, решение 2).
"""

import hashlib
import secrets
from datetime import timedelta
from typing import Optional

from fastapi import HTTPException, Request, Response
from sqlmodel import Session, select

from app.core.config import get_settings
from app.core.tz import as_utc, utc_now
from app.models.events import VisitorSession

SESSION_COOKIE = "visitor_session"
CSRF_COOKIE = "visitor_csrf"
CSRF_HEADER = "x-csrf-token"
SESSION_TTL_DAYS = 180

settings = get_settings()


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def current_visitor(request: Request, db: Session) -> Optional[VisitorSession]:
    """Сессия из cookie либо None; чтение никогда не создаёт идентичность."""
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        return None
    visitor = db.exec(
        select(VisitorSession).where(VisitorSession.token_hash == hash_token(token))
    ).first()
    if visitor is None or as_utc(visitor.expires_at) <= utc_now():
        return None
    return visitor


def require_visitor(request: Request, db: Session) -> VisitorSession:
    """Изменяющие запросы: действующая сессия + совпадение CSRF-токена."""
    visitor = current_visitor(request, db)
    if visitor is None:
        raise HTTPException(status_code=401, detail="active visitor session required")
    header_token = request.headers.get(CSRF_HEADER)
    cookie_token = request.cookies.get(CSRF_COOKIE)
    if not header_token or not cookie_token:
        raise HTTPException(status_code=403, detail="missing CSRF token")
    if not secrets.compare_digest(header_token.encode(), cookie_token.encode()):
        raise HTTPException(status_code=403, detail="invalid CSRF token")
    if not secrets.compare_digest(hash_token(header_token), visitor.csrf_hash):
        raise HTTPException(status_code=403, detail="invalid CSRF token")
    return visitor


def cookie_secure(request: Request) -> bool:
    # Локальный HTTP не требует настройки: Secure включается только для HTTPS.
    return request.url.scheme == "https" or settings.PUBLIC_BASE_URL.startswith("https://")


def create_visitor_session(db: Session, nickname: str) -> tuple[VisitorSession, str, str]:
    """Возвращает запись сессии и сырые токены для cookie; в БД — только хеши."""
    session_token = secrets.token_urlsafe(32)
    csrf_token = secrets.token_urlsafe(32)
    now = utc_now()
    visitor = VisitorSession(
        token_hash=hash_token(session_token),
        csrf_hash=hash_token(csrf_token),
        nickname=nickname,
        created_at=now,
        expires_at=now + timedelta(days=SESSION_TTL_DAYS),
    )
    db.add(visitor)
    db.commit()
    db.refresh(visitor)
    return visitor, session_token, csrf_token


def set_visitor_cookies(
    response: Response, request: Request, session_token: str, csrf_token: str
) -> None:
    common = {
        "path": "/",
        "max_age": SESSION_TTL_DAYS * 24 * 3600,
        "samesite": "lax",
        "secure": cookie_secure(request),
    }
    # session — HttpOnly; csrf читается фронтендом для заголовка запроса.
    response.set_cookie(SESSION_COOKIE, session_token, httponly=True, **common)
    response.set_cookie(CSRF_COOKIE, csrf_token, httponly=False, **common)
