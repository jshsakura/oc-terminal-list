"""pane 칸막이: 한 pane 이 폭주해도 그 pane 의 범인만 멈춘다(2026-12-14 a1 OOM 사고)."""
import pytest

import pane_guard
import pane_guard_watch


@pytest.fixture
def guard_on(monkeypatch, tmp_path):
    monkeypatch.setattr(pane_guard, "ENABLED", True)
    monkeypatch.setattr(pane_guard, "SYSTEMD_RUN", "/usr/bin/systemd-run")
    monkeypatch.setattr(pane_guard, "available", lambda: True)


def test_wraps_the_shell_in_a_capped_user_scope(guard_on):
    argv = pane_guard.wrap("abc-123", "/bin/zsh")
    assert argv[:1] == ["env"]
    assert "--user" in argv and "--scope" in argv
    assert f"MemoryMax={pane_guard.MEMORY_MAX}" in argv
    assert f"MemoryHigh={pane_guard.MEMORY_HIGH}" in argv
    assert argv[-2:] == ["--", "/bin/zsh"]
    unit = next(a for a in argv if a.startswith("--unit=")).removeprefix("--unit=")
    assert pane_guard.session_of_unit(unit) == "abc-123"


def test_no_shell_means_the_login_shell_like_tmux(guard_on):
    argv = pane_guard.wrap("abc", None)
    assert argv[-1] == "-l"


def test_each_open_gets_its_own_unit(guard_on):
    """옛 scope 가 남아 있어도 같은 세션을 다시 열 수 있어야 한다."""
    assert pane_guard.unit_name("abc") != pane_guard.unit_name("abc")


def test_falls_back_to_plain_when_unavailable(monkeypatch):
    monkeypatch.setattr(pane_guard, "available", lambda: False)
    assert pane_guard.wrap("abc", "/bin/zsh") is None


def test_odd_session_names_are_not_wrapped(guard_on):
    assert pane_guard.wrap("a b;rm", "/bin/zsh") is None


def test_session_of_unit_rejects_others():
    assert pane_guard.session_of_unit("tmux-spawn-1.scope") is None
    assert pane_guard.session_of_unit("itl-pane-9bf9-uuid-x-a1b2c3.scope") == "9bf9-uuid-x"


def test_reads_oom_kill_from_memory_events(tmp_path):
    scope = tmp_path / "app.slice" / "itl-pane-s1-aaaaaa.scope"
    scope.mkdir(parents=True)
    (scope / "memory.events").write_text("low 0\nhigh 12\nmax 3\noom 1\noom_kill 2\n")
    assert pane_guard_watch.scan(str(tmp_path)) == {"itl-pane-s1-aaaaaa.scope": 2}


def test_new_kills_counts_only_increases():
    assert pane_guard_watch.new_kills({"a": 1, "b": 0}, {"a": 1, "b": 2, "c": 1}) == [("b", 2), ("c", 1)]


@pytest.mark.anyio
async def test_watcher_notifies_the_pane_after_baseline():
    state = {"itl-pane-s1-aaaaaa.scope": 0}
    told = []

    async def notify(session, count):
        told.append((session, count))

    w = pane_guard_watch.PaneGuardWatcher(notify=notify, scan_fn=lambda: dict(state))
    await w.tick()                       # 기준
    state["itl-pane-s1-aaaaaa.scope"] = 1
    await w.tick()
    await w.tick()                       # 같은 일을 두 번 알리지 않는다
    assert told == [("s1", 1)]


@pytest.mark.anyio
async def test_first_tick_does_not_replay_old_kills():
    """서버를 재시작할 때마다 예전 일을 또 알리면 알림을 안 믿게 된다."""
    told = []

    async def notify(session, count):
        told.append(session)

    w = pane_guard_watch.PaneGuardWatcher(notify=notify, scan_fn=lambda: {"itl-pane-s1-aaaaaa.scope": 5})
    await w.tick()
    assert told == []


@pytest.mark.anyio
async def test_create_session_retries_plain_when_guard_fails(monkeypatch):
    """⚠️ 칸막이를 못 씌웠다고 터미널이 안 열리면 안 된다."""
    import tmux_manager as tm

    calls = []
    mgr = tm.TmuxManager(socket_name="unused")

    async def fake_run(*args, check=True, capture=True):
        calls.append(args)
        return 0, "", ""

    exists = {"n": 0}

    async def fake_exists(session_id):
        exists["n"] += 1
        return exists["n"] > 1          # 처음(이미 있나?)만 없음, 그 뒤로는 있음

    async def not_landed(session_id):
        return False

    monkeypatch.setattr(pane_guard, "wrap", lambda sid, shell: ["env", "systemd-run", "--", "/bin/zsh"])
    monkeypatch.setattr(mgr, "_run", fake_run)
    monkeypatch.setattr(mgr, "session_exists", fake_exists)
    monkeypatch.setattr(mgr, "_landed_in_guard", not_landed)
    await mgr.create_session("s1", shell="/bin/zsh")
    news = [c for c in calls if "new-session" in c]
    assert len(news) == 2
    assert "systemd-run" in news[0] and "systemd-run" not in news[1]
    assert any(c[:1] == ("kill-session",) for c in calls)
