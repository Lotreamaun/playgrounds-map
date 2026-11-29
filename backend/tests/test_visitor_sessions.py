"""Браузерная идентичность (tasks 1.2–1.3): сессия, cookie, CSRF, приватность."""

import hashlib
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
from sqlmodel import Session, select

import app.main as main_module
from app.core.database import engine
from app.models.events import VisitorSession


def _future_payload() -> dict:
    day = (datetime.now(timezone.utc) + timedelta(days=2)).date()
    return {"date": day.isoformat(), "time": "18:00", "format": "3x3", "target_players": 6}


def test_get_without_session_returns_null_and_creates_nothing(client):
    assert client.get("/visitor/session").json() == {"nickname": None}
    with Session(engine) as db:
        assert db.exec(select(VisitorSession)).all() == []


def test_post_creates_identity_and_sets_cookies(client):
    response = client.post("/visitor/session", json={"nickname": "  Гость  "})
    assert response.status_code == 200
    assert response.json() == {"nickname": "Гость"}
    assert client.get("/visitor/session").json() == {"nickname": "Гость"}


def test_repeat_post_returns_session_without_nickname_change(make_visitor):
    visitor = make_visitor("Оригинал")
    repeat = visitor.post("/visitor/session", json={"nickname": "Другой"})
    assert repeat.status_code == 200
    assert repeat.json() == {"nickname": "Оригинал"}
    assert visitor.get("/visitor/session").json() == {"nickname": "Оригинал"}


def test_nickname_validation(client):
    assert client.post("/visitor/session", json={"nickname": "   "}).status_code == 422
    assert client.post("/visitor/session", json={"nickname": "x" * 41}).status_code == 422
    ok = client.post("/visitor/session", json={"nickname": "y" * 40})
    assert ok.status_code == 200
    assert ok.json() == {"nickname": "y" * 40}


def test_only_token_hashes_are_stored(make_visitor):
    visitor = make_visitor("Хеш")
    raw_session = visitor.cookies.get("visitor_session")
    raw_csrf = visitor.cookies.get("visitor_csrf")
    assert raw_session and raw_csrf
    with Session(engine) as db:
        record = db.exec(select(VisitorSession)).one()
        assert record.token_hash != raw_session
        assert record.csrf_hash != raw_csrf
        assert record.token_hash == hashlib.sha256(raw_session.encode()).hexdigest()
        assert record.csrf_hash == hashlib.sha256(raw_csrf.encode()).hexdigest()


def test_local_http_cookies_are_not_secure_with_long_max_age(client):
    response = client.post("/visitor/session", json={"nickname": "Локал"})
    cookies = response.headers.get_list("set-cookie")
    session_cookie = next(c for c in cookies if c.startswith("visitor_session="))
    csrf_cookie = next(c for c in cookies if c.startswith("visitor_csrf="))
    # 180 дней и SameSite=Lax; локальный HTTP не требует Secure.
    assert "max-age=15552000" in session_cookie.lower()
    assert "samesite=lax" in session_cookie.lower()
    assert "secure" not in session_cookie.lower()
    assert "httponly" in session_cookie.lower()
    assert "httponly" not in csrf_cookie.lower()  # csrf читается фронтендом
    assert "secure" not in csrf_cookie.lower()


def test_https_request_sets_secure_cookies():
    secure_client = TestClient(main_module.app, base_url="https://testserver")
    response = secure_client.post("/visitor/session", json={"nickname": "Секьюр"})
    for cookie in response.headers.get_list("set-cookie"):
        assert "secure" in cookie.lower()


def test_https_public_base_url_sets_secure_cookies(client, monkeypatch):
    from app.routers import visitor as visitor_router

    monkeypatch.setattr(visitor_router.settings, "PUBLIC_BASE_URL", "https://courtmap.example.com")
    response = client.post("/visitor/session", json={"nickname": "Прод"})
    for cookie in response.headers.get_list("set-cookie"):
        assert "secure" in cookie.lower()


def test_visitor_responses_are_not_cached(client):
    assert client.get("/visitor/session").headers["cache-control"] == "no-store"


def test_event_mutation_without_csrf_rejected(client, create_court):
    court = create_court()
    client.post("/visitor/session", json={"nickname": "Без CSRF"})

    response = client.post(f"/courts/{court['id']}/events", json=_future_payload())
    assert response.status_code == 403

    forged = client.post(
        f"/courts/{court['id']}/events",
        json=_future_payload(),
        headers={"X-CSRF-Token": "forged"},
    )
    assert forged.status_code == 403
    # Данные не изменились.
    assert client.get("/events").json() == []


def test_event_mutation_requires_matching_csrf_cookie(client, create_court):
    court = create_court()
    client.post("/visitor/session", json={"nickname": "Два фактора"})
    raw_csrf = client.cookies.get("visitor_csrf")
    assert raw_csrf is not None

    client.cookies.delete("visitor_csrf")
    missing = client.post(
        f"/courts/{court['id']}/events",
        json=_future_payload(),
        headers={"X-CSRF-Token": raw_csrf},
    )
    assert missing.status_code == 403

    client.cookies.set("visitor_csrf", "different")
    mismatched = client.post(
        f"/courts/{court['id']}/events",
        json=_future_payload(),
        headers={"X-CSRF-Token": raw_csrf},
    )
    assert mismatched.status_code == 403
    assert client.get("/events").json() == []


def test_event_mutation_without_session_rejected(client, create_court):
    court = create_court()
    assert client.post(f"/courts/{court['id']}/events", json=_future_payload()).status_code == 401


def test_other_browser_is_separate_identity(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Первый")
    event = organizer.post(f"/courts/{court['id']}/events", json=_future_payload()).json()

    other = make_visitor("Второй")
    detail = other.get(f"/events/{event['id']}").json()
    assert detail["viewer"]["nickname"] == "Второй"
    assert detail["viewer"]["is_joined"] is False
    assert detail["viewer"]["is_organizer"] is False
    # Чужой браузер не управляет чужой игрой.
    assert other.patch(f"/events/{event['id']}", json={"target_players": 3}).status_code == 403
    assert other.post(f"/events/{event['id']}/cancel").status_code == 403


def test_public_models_expose_no_tokens_ids_or_ips(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Ник")
    event = organizer.post(f"/courts/{court['id']}/events", json=_future_payload()).json()
    guest = make_visitor("Гость")
    assert guest.put(f"/events/{event['id']}/participation").status_code == 200

    detail = client.get(f"/events/{event['id']}").json()
    assert set(detail) == {
        "id",
        "court_id",
        "starts_at",
        "time_zone",
        "format",
        "target_players",
        "comment",
        "status",
        "participant_count",
        "participants",
        "viewer",
    }
    assert all(isinstance(nick, str) for nick in detail["participants"])
    assert detail["viewer"] is None  # аноним — без прав и без внутренней информации

    summaries = client.get("/events").json()
    assert summaries
    assert set(summaries[0]) == {
        "id",
        "court_id",
        "starts_at",
        "time_zone",
        "format",
        "target_players",
        "participant_count",
        "status",
    }
