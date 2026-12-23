"""호스트가 꺼져 있어도 탭 닫기는 끝나고, 못 지운 세션은 호스트가 돌아오면 지운다.

사고(2026-12-14): 분할 탭의 한 pane 이 꺼진 호스트(15초 응답 없음)에 붙어 있었다. 닫기를
누르면 원격 세션 종료가 500 으로 실패했고, 클라이언트는 네 번 다시 묻느라 1분 넘게 기다린 뒤
"원격 세션을 종료하지 못했습니다" 를 띄웠다. 세션은 호스트가 돌아오면 고아로 다시 보였다.
"""

import pytest

import host_tmux
import pending_remote_kills
from host_manager import HostConnectError
from routes import hosts as hosts_route
from sqlite_storage import SQLiteStorage

HOST = {"id": "h1", "hostname": "10.0.0.9", "auth_method": "password", "multiplexer": "tmux"}


class FakeStorage:
    def __init__(self, hosts=None, pending=None):
        self.hosts = hosts or {}
        self.pending = list(pending or [])
        self.dropped = []

    async def list_pending_kills(self):
        return list(self.pending)

    async def get_host(self, host_id, username):
        return self.hosts.get(host_id)

    async def drop_pending_kill(self, host_id, session):
        self.dropped.append((host_id, session))
        self.pending = [p for p in self.pending if (p["host_id"], p["session"]) != (host_id, session)]


def _item(session="mobile-1", queued_at=1_000_000):
    return {"username": "admin", "host_id": "h1", "session": session, "queued_at": queued_at}


@pytest.mark.anyio
async def test_still_unreachable_stays_queued():
    store = FakeStorage({"h1": HOST}, [_item()])

    async def kill(*_a, **_k):
        raise HostConnectError("연결 실패: 응답 없음")

    assert await pending_remote_kills.retry_once(store, kill, now=1_000) == 0
    assert store.dropped == []


@pytest.mark.anyio
async def test_back_online_kills_and_clears():
    store = FakeStorage({"h1": HOST}, [_item()])
    calls = []

    async def kill(host, username, session, **kw):
        calls.append((host["id"], session, kw))

    assert await pending_remote_kills.retry_once(store, kill, now=1_000) == 1
    assert calls == [("h1", "mobile-1", {"allow_attached": False})]
    assert store.dropped == [("h1", "mobile-1")]


@pytest.mark.anyio
async def test_someone_using_it_again_is_left_alone():
    """⚠️ 붙어 있으면 누군가 다시 열어 쓰는 중이다. 죽이지 않고 대기열에서만 뺀다."""
    store = FakeStorage({"h1": HOST}, [_item()])

    async def kill(*_a, **_k):
        raise host_tmux.SessionInUseError("mobile-1")

    assert await pending_remote_kills.retry_once(store, kill, now=1_000) == 1
    assert store.dropped == [("h1", "mobile-1")]


@pytest.mark.anyio
async def test_deleted_host_or_too_old_is_given_up():
    store = FakeStorage({}, [_item()])

    async def kill(*_a, **_k):
        raise AssertionError("지워진 호스트에 연결하면 안 된다")

    assert await pending_remote_kills.retry_once(store, kill, now=1_000) == 1

    old = FakeStorage({"h1": HOST}, [_item(queued_at=0)])
    assert await pending_remote_kills.retry_once(
        old, kill, now=pending_remote_kills.MAX_AGE_SEC + 10) == 1


@pytest.mark.anyio
async def test_route_defers_instead_of_failing(monkeypatch):
    queued = []

    class RouteStorage:
        async def get_host(self, host_id, username):
            return HOST

        async def queue_pending_kill(self, username, host_id, session):
            queued.append((username, host_id, session))

    async def unreachable(*_a, **_k):
        raise HostConnectError("연결 실패: 10.0.0.9:22 응답 없음 (15초 시간 초과)")

    monkeypatch.setattr(hosts_route, "storage", RouteStorage())
    monkeypatch.setattr(hosts_route, "kill_session_on_host", unreachable)
    res = await hosts_route.kill_host_tmux(
        "h1", force=False, session="mobile-1", allow_attached=True, recreate=False, username="admin")
    assert res["status"] == "deferred"
    assert queued == [("admin", "h1", "mobile-1")]


@pytest.mark.anyio
async def test_restart_still_reports_failure(monkeypatch):
    """재시작(recreate)은 곧바로 다시 붙을 것이라 미루면 안 된다. 실패는 실패로 알린다."""
    class RouteStorage:
        async def get_host(self, host_id, username):
            return HOST

    async def unreachable(*_a, **_k):
        raise HostConnectError("연결 실패")

    monkeypatch.setattr(hosts_route, "storage", RouteStorage())
    monkeypatch.setattr(hosts_route, "kill_session_on_host", unreachable)
    with pytest.raises(hosts_route.HTTPException) as e:
        await hosts_route.kill_host_tmux(
            "h1", force=False, session="mobile-1", allow_attached=True, recreate=True, username="admin")
    assert e.value.status_code == 500


@pytest.mark.anyio
async def test_storage_queue_roundtrip(tmp_path):
    store = SQLiteStorage(str(tmp_path / "t.db"))
    await store.queue_pending_kill("admin", "h1", "mobile-1")
    await store.queue_pending_kill("admin", "h1", "mobile-1")   # 두 번 적어도 한 줄
    rows = await store.list_pending_kills()
    assert [(r["host_id"], r["session"]) for r in rows] == [("h1", "mobile-1")]
    await store.drop_pending_kill("h1", "mobile-1")
    assert await store.list_pending_kills() == []
