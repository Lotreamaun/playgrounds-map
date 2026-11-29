"""GET|POST /visitor/session: первичная браузерная идентичность."""

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel
from sqlmodel import Session

from app.core.config import get_settings
from app.core.database import get_session
from app.core.rate_limit import SlidingWindowLimiter, client_ip
from app.services import visitor_service

router = APIRouter(prefix="/visitor", tags=["visitor"])

settings = get_settings()

# Создание сессии — не операция над существующими правами, ограничивается по IP
# (design.md, решение 2); последующие операции уже требуют CSRF.
session_limiter = SlidingWindowLimiter(
    max_events=settings.VISITOR_SESSION_MAX_PER_WINDOW,
    window_seconds=settings.VISITOR_SESSION_WINDOW_SECONDS,
)

MAX_NICKNAME_LENGTH = 40


class VisitorPublic(BaseModel):
    nickname: Optional[str] = None


class VisitorCreate(BaseModel):
    nickname: str


def _clean_nickname(raw: str) -> str:
    nickname = raw.strip()
    if not nickname or len(nickname) > MAX_NICKNAME_LENGTH:
        raise HTTPException(
            status_code=422,
            detail=f"nickname must be 1-{MAX_NICKNAME_LENGTH} characters after trimming",
        )
    return nickname


@router.get("/session", response_model=VisitorPublic)
def read_session(request: Request, db: Session = Depends(get_session)) -> VisitorPublic:
    visitor = visitor_service.current_visitor(request, db)
    return VisitorPublic(nickname=visitor.nickname if visitor is not None else None)


@router.post("/session", response_model=VisitorPublic)
def create_session(
    payload: VisitorCreate,
    request: Request,
    response: Response,
    db: Session = Depends(get_session),
) -> VisitorPublic:
    # Повторный POST с валидной сессией возвращает её без смены ника.
    visitor = visitor_service.current_visitor(request, db)
    if visitor is not None:
        return VisitorPublic(nickname=visitor.nickname)

    ip = client_ip(request, trust_proxy=settings.TRUST_PROXY_HEADERS)
    if not session_limiter.allow(ip):
        raise HTTPException(
            status_code=429,
            detail="too many sessions created from this address, try again later",
            headers={"Retry-After": str(session_limiter.retry_after(ip))},
        )

    nickname = _clean_nickname(payload.nickname)
    visitor, session_token, csrf_token = visitor_service.create_visitor_session(db, nickname)
    visitor_service.set_visitor_cookies(response, request, session_token, csrf_token)
    return VisitorPublic(nickname=visitor.nickname)
