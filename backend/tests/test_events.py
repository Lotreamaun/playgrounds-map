"""События на площадках (tasks 2.1–2.4): API, участие, время, лимиты."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Event

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.core.database import engine
from app.models.events import CourtEvent, EventParticipant
from app.routers import events as events_router


def _payload(**overrides) -> dict:
    day = (datetime.now(timezone.utc) + timedelta(days=2)).date()
    base = {"date": day.isoformat(), "time": "18:00", "format": "3x3", "target_players": 6}
    base.update(overrides)
    return base


def _create_event(visitor: TestClient, court_id: int, **overrides) -> dict:
    response = visitor.post(f"/courts/{court_id}/events", json=_payload(**overrides))
    assert response.status_code == 201, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def _past_day() -> str:
    # Сегодня 00:30 по Тбилиси — всегда прошедший момент (вчера 20:30 UTC).
    return datetime.now(timezone.utc).date().isoformat()


def _make_started(db_session: Session, event_id: int) -> None:
    row = db_session.get(CourtEvent, event_id)
    assert row is not None
    row.starts_at = datetime.now(timezone.utc) - timedelta(hours=1)
    db_session.add(row)
    db_session.commit()


def test_create_event_adds_organizer_and_returns_card(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Организатор")
    event = _create_event(organizer, court["id"], comment="  Ждём всех!  ")
    assert event["status"] == "scheduled"
    assert event["participant_count"] == 1
    assert event["participants"] == ["Организатор"]
    assert event["comment"] == "Ждём всех!"
    assert event["time_zone"] == "Asia/Tbilisi"
    assert event["viewer"] == {"nickname": "Организатор", "is_joined": True, "is_organizer": True}


def test_starts_at_converted_from_tbilisi_to_utc(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Тбилиси")
    event = _create_event(organizer, court["id"], date="2026-12-01", time="00:30")
    starts_at = datetime.fromisoformat(event["starts_at"].replace("Z", "+00:00"))
    # 00:30 по Тбилиси (UTC+4) = 20:30 UTC предыдущего дня.
    assert starts_at == datetime(2026, 11, 30, 20, 30, tzinfo=timezone.utc)


def test_create_event_validation(client, make_visitor, create_court, admin_client):
    court = create_court()
    visitor = make_visitor("Валидатор")

    assert visitor.post(f"/courts/{court['id']}/events", json=_payload(format="7x7")).status_code == 422
    assert visitor.post(f"/courts/{court['id']}/events", json=_payload(target_players=1)).status_code == 422
    assert visitor.post(f"/courts/{court['id']}/events", json=_payload(target_players=101)).status_code == 422
    assert visitor.post(f"/courts/{court['id']}/events", json=_payload(comment="к" * 501)).status_code == 422
    # Прошедшее время по Тбилиси отклоняется.
    assert visitor.post(
        f"/courts/{court['id']}/events", json=_payload(date=_past_day(), time="00:30")
    ).status_code == 422
    # Несуществующая и скрытая площадки недоступны.
    assert visitor.post("/courts/999/events", json=_payload()).status_code == 404
    hidden = create_court()
    admin_client.post(f"/admin/courts/{hidden['id']}/hide", json={})
    assert visitor.post(f"/courts/{hidden['id']}/events", json=_payload()).status_code == 404

    # Ни одна отклонённая попытка не создала ни игры, ни участника.
    assert client.get("/events").json() == []
    with Session(engine) as db:
        assert db.exec(select(EventParticipant)).all() == []


def test_failed_create_leaves_no_event_without_organizer(
    client, make_visitor, create_court, monkeypatch
):
    from app.routers import events as events_router

    class BrokenParticipant:
        def __init__(self, *args, **kwargs):
            raise RuntimeError("boom")

    court = create_court()
    visitor = make_visitor("Атом")
    monkeypatch.setattr(events_router, "EventParticipant", BrokenParticipant)
    with pytest.raises(RuntimeError):
        visitor.post(f"/courts/{court['id']}/events", json=_payload())
    # Транзакция откатилась целиком: игры без организатора не осталось.
    with Session(engine) as db:
        assert db.exec(select(CourtEvent)).all() == []
        assert db.exec(select(EventParticipant)).all() == []


def test_upcoming_listing_filters_cancelled_started_and_hidden(
    client, admin_client, make_visitor, create_court, db_session
):
    court = create_court()
    organizer = make_visitor("Листер")
    upcoming = _create_event(organizer, court["id"])
    cancelled = _create_event(organizer, court["id"])
    started = _create_event(organizer, court["id"])

    assert organizer.post(f"/events/{cancelled['id']}/cancel").status_code == 200
    _make_started(db_session, started["id"])

    hidden_court = create_court()
    _create_event(organizer, hidden_court["id"])
    admin_client.post(f"/admin/courts/{hidden_court['id']}/hide", json={})

    listing = client.get("/events").json()
    ids = {item["id"] for item in listing}
    assert upcoming["id"] in ids
    assert cancelled["id"] not in ids
    assert started["id"] not in ids
    item = next(item for item in listing if item["id"] == upcoming["id"])
    assert item["participant_count"] == 1


def test_direct_link_keeps_started_and_cancelled_cards(
    client, make_visitor, create_court, db_session
):
    court = create_court()
    organizer = make_visitor("Директ")
    event = _create_event(organizer, court["id"])
    guest = make_visitor("Гость")
    assert guest.put(f"/events/{event['id']}/participation").status_code == 200

    # Отмена при наличии участника: карточка остаётся публичной со статусом и составом.
    assert organizer.post(f"/events/{event['id']}/cancel").status_code == 200
    cancelled = client.get(f"/events/{event['id']}").json()
    assert cancelled["status"] == "cancelled"
    assert cancelled["participant_count"] == 2
    assert "Гость" in cancelled["participants"]

    # Начавшаяся игра тоже доступна по прямой ссылке.
    started = _create_event(organizer, court["id"])
    _make_started(db_session, started["id"])
    detail = client.get(f"/events/{started['id']}")
    assert detail.status_code == 200
    assert detail.json()["status"] == "scheduled"


def test_event_responses_are_not_stored(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])
    assert client.get("/events").headers["cache-control"] == "no-store"
    assert client.get(f"/events/{event['id']}").headers["cache-control"] == "no-store"


def test_join_is_idempotent_and_unique(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])
    guest = make_visitor("Гость")

    first = guest.put(f"/events/{event['id']}/participation")
    second = guest.put(f"/events/{event['id']}/participation")
    assert first.status_code == 200
    assert second.status_code == 200

    detail = client.get(f"/events/{event['id']}").json()
    assert detail["participant_count"] == 2
    assert detail["participants"].count("Гость") == 1
    assert guest.get(f"/events/{event['id']}").json()["viewer"]["is_joined"] is True


def test_concurrent_duplicate_joins_remain_unique(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])
    racer = make_visitor("Гонка")

    def join(_) -> TestClient:
        return racer.put(f"/events/{event['id']}/participation")

    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(executor.map(join, range(2)))
    assert all(response.status_code == 200 for response in responses)

    detail = client.get(f"/events/{event['id']}").json()
    assert detail["participant_count"] == 2
    assert detail["participants"].count("Гонка") == 1


def test_participation_exceeds_target_without_limit(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"], target_players=2)
    for name in ("Гость1", "Гость2"):
        guest = make_visitor(name)
        assert guest.put(f"/events/{event['id']}/participation").status_code == 200
    detail = client.get(f"/events/{event['id']}").json()
    assert detail["participant_count"] == 3  # N > M: цель, не лимит


def test_cancel_own_rsvp_and_rejoin(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])
    guest = make_visitor("Гость")
    assert guest.put(f"/events/{event['id']}/participation").status_code == 200

    left = guest.delete(f"/events/{event['id']}/participation")
    assert left.status_code == 200
    assert left.json()["participant_count"] == 1
    assert "Гость" not in left.json()["participants"]
    assert left.json()["viewer"]["is_joined"] is False

    # Повторная запись снова доступна.
    rejoined = guest.put(f"/events/{event['id']}/participation")
    assert rejoined.status_code == 200
    assert rejoined.json()["participant_count"] == 2


def test_organizer_cannot_leave_own_event(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])

    response = organizer.delete(f"/events/{event['id']}/participation")
    assert response.status_code == 409
    detail = client.get(f"/events/{event['id']}").json()
    assert detail["participants"] == ["Кэп"]


def test_join_and_leave_rejected_after_start_or_cancellation(
    client, make_visitor, create_court, db_session
):
    court = create_court()
    organizer = make_visitor("Кэп")
    started = _create_event(organizer, court["id"])
    _make_started(db_session, started["id"])

    guest = make_visitor("Гость")
    assert guest.put(f"/events/{started['id']}/participation").status_code == 409
    assert guest.delete(f"/events/{started['id']}/participation").status_code == 409

    cancelled = _create_event(organizer, court["id"])
    assert organizer.post(f"/events/{cancelled['id']}/cancel").status_code == 200
    assert guest.put(f"/events/{cancelled['id']}/participation").status_code == 409

    detail = client.get(f"/events/{cancelled['id']}").json()
    assert detail["participant_count"] == 1  # состав не изменился


def test_organizer_edits_while_alone(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Редактор")
    event = _create_event(organizer, court["id"])

    day = (datetime.now(timezone.utc) + timedelta(days=3)).date().isoformat()
    patched = organizer.patch(
        f"/events/{event['id']}",
        json={"date": day, "target_players": 8, "comment": "  Перенос  "},
    )
    assert patched.status_code == 200
    body = patched.json()
    assert body["target_players"] == 8
    assert body["comment"] == "Перенос"
    assert body["participant_count"] == 1  # участие организатора сохраняется
    # Меняется только дата, локальное время дня сохраняется.
    old = datetime.fromisoformat(event["starts_at"].replace("Z", "+00:00"))
    new = datetime.fromisoformat(body["starts_at"].replace("Z", "+00:00"))
    assert new - old == timedelta(days=1)


def test_editing_locked_after_another_rsvp(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Редактор")
    event = _create_event(organizer, court["id"])
    guest = make_visitor("Гость")
    assert guest.put(f"/events/{event['id']}/participation").status_code == 200

    locked = organizer.patch(f"/events/{event['id']}", json={"target_players": 10})
    assert locked.status_code == 409
    assert "cancel" in locked.json()["detail"].lower()
    # Чужой не редактирует вовсе.
    assert guest.patch(f"/events/{event['id']}", json={"target_players": 10}).status_code == 403


def test_edit_and_join_observe_the_same_event_order(make_visitor, create_court, monkeypatch):
    organizer = make_visitor("Организатор")
    visitor = make_visitor("Гость")
    event = _create_event(organizer, create_court()["id"])
    path = f"/events/{event['id']}"
    edit_checked_participants = Event()
    resume_edit = Event()
    join_read_event = Event()
    original_participants = events_router._participants
    original_joinable = events_router._ensure_joinable

    def pause_after_participant_read(db, event_id):
        participants = original_participants(db, event_id)
        if not edit_checked_participants.is_set():
            edit_checked_participants.set()
            assert resume_edit.wait(timeout=3)
        return participants

    def check_joinable(event):
        join_read_event.set()
        original_joinable(event)

    monkeypatch.setattr(events_router, "_participants", pause_after_participant_read)
    monkeypatch.setattr(events_router, "_ensure_joinable", check_joinable)
    with ThreadPoolExecutor(max_workers=2) as executor:
        edit = executor.submit(organizer.patch, path, json={"target_players": 12})
        try:
            assert edit_checked_participants.wait(timeout=3)
            join = executor.submit(visitor.put, f"{path}/participation")
            assert not join_read_event.wait(timeout=0.2)
        finally:
            resume_edit.set()
        assert edit.result(timeout=3).status_code == 200
        joined = join.result(timeout=3)
    assert joined.status_code == 200
    assert joined.json()["target_players"] == 12
    assert joined.json()["participant_count"] == 2


def test_edit_rejects_past_time_and_closed_states(client, make_visitor, create_court, db_session):
    court = create_court()
    organizer = make_visitor("Редактор")
    event = _create_event(organizer, court["id"])

    past = organizer.patch(f"/events/{event['id']}", json={"date": _past_day(), "time": "00:30"})
    assert past.status_code == 422

    cancelled = _create_event(organizer, court["id"])
    organizer.post(f"/events/{cancelled['id']}/cancel")
    assert organizer.patch(f"/events/{cancelled['id']}", json={"target_players": 5}).status_code == 409

    started = _create_event(organizer, court["id"])
    _make_started(db_session, started["id"])
    assert organizer.patch(f"/events/{started['id']}", json={"target_players": 5}).status_code == 409


def test_cancel_is_idempotent_and_closes_the_event(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])
    guest = make_visitor("Гость")

    first = organizer.post(f"/events/{event['id']}/cancel")
    assert first.status_code == 200
    assert first.json()["status"] == "cancelled"
    second = organizer.post(f"/events/{event['id']}/cancel")
    assert second.status_code == 200
    assert second.json()["status"] == "cancelled"

    assert guest.put(f"/events/{event['id']}/participation").status_code == 409
    assert client.get("/events").json() == []


def test_non_organizer_cannot_cancel(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])
    guest = make_visitor("Гость")

    assert guest.post(f"/events/{event['id']}/cancel").status_code == 403
    assert client.get(f"/events/{event['id']}").json()["status"] == "scheduled"


def test_hidden_court_hides_events_from_public(client, admin_client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])
    admin_client.post(f"/admin/courts/{court['id']}/hide", json={})

    assert client.get("/events").json() == []
    assert client.get(f"/events/{event['id']}").status_code == 404
    guest = make_visitor("Гость")
    assert guest.put(f"/events/{event['id']}/participation").status_code == 404


def test_unknown_event_returns_404(client):
    assert client.get("/events/999").status_code == 404


def test_event_creation_rate_limited(client, make_visitor, create_court):
    court = create_court()
    spammer = make_visitor("Спамер")
    for _ in range(5):
        _create_event(spammer, court["id"])
    sixth = spammer.post(f"/courts/{court['id']}/events", json=_payload())
    assert sixth.status_code == 429
    assert "retry-after" in sixth.headers
    # Отклонённое действие не применено.
    assert len(client.get("/events").json()) == 5


def test_participation_changes_rate_limited(client, make_visitor, create_court):
    court = create_court()
    organizer = make_visitor("Кэп")
    event = _create_event(organizer, court["id"])
    guest = make_visitor("Гость")
    for _ in range(30):
        assert guest.put(f"/events/{event['id']}/participation").status_code == 200
    limited = guest.put(f"/events/{event['id']}/participation")
    assert limited.status_code == 429
    assert "retry-after" in limited.headers
    # Состав не изменился от отклонённой попытки.
    assert client.get(f"/events/{event['id']}").json()["participant_count"] == 2
