"""pane 칸막이가 무언가를 멈추면 그 탭에 알린다.

커널은 `MemoryMax` 를 넘은 scope 안에서 가장 큰 프로세스를 조용히 죽인다. 알리지 않으면
사용자는 "테스트가 이유 없이 죽었다" 로만 보고 같은 명령을 다시 돌린다(그러면 또 죽는다).
scope 마다 `memory.events` 의 `oom_kill` 수를 보고, 늘어난 pane 을 프론트에 알린다.

읽는 것은 cgroup 파일 몇 개뿐이라 몇 초마다 봐도 부담이 없다(SSH 도 tmux 호출도 없다).
"""
from __future__ import annotations

import asyncio
import glob
import logging
import os

import pane_guard

logger = logging.getLogger(__name__)

INTERVAL_SEC = 3.0


def scope_root(uid: int | None = None) -> str:
    uid = os.getuid() if uid is None else uid
    return f"/sys/fs/cgroup/user.slice/user-{uid}.slice/user@{uid}.service"


def read_oom_kills(path: str) -> int | None:
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                key, _, value = line.partition(" ")
                if key == "oom_kill":
                    return int(value)
    except (OSError, ValueError):
        return None
    return 0


def scan(root: str | None = None) -> dict[str, int]:
    """{scope 이름: 지금까지 죽인 수}."""
    pattern = os.path.join(root or scope_root(), "**", f"{pane_guard.UNIT_PREFIX}*.scope", "memory.events")
    found: dict[str, int] = {}
    for path in glob.glob(pattern, recursive=True):
        count = read_oom_kills(path)
        if count is not None:
            found[os.path.basename(os.path.dirname(path))] = count
    return found


def new_kills(before: dict[str, int], now: dict[str, int]) -> list[tuple[str, int]]:
    """처음 보는 scope 는 0 에서 시작한 것으로 본다. 감시기가 늦게 떠도 이미 난 일을 놓치지 않는다."""
    return [(unit, count - before.get(unit, 0)) for unit, count in now.items() if count > before.get(unit, 0)]


class PaneGuardWatcher:
    def __init__(self, notify=None, scan_fn=None, interval=INTERVAL_SEC):
        self._notify = notify
        self._scan = scan_fn or scan
        self._interval = interval
        self._seen: dict[str, int] | None = None
        self._task: asyncio.Task | None = None

    async def tick(self) -> list[tuple[str, int]]:
        now = self._scan()
        # 서버가 막 뜬 첫 회는 기준만 잡는다. 재시작 전에 이미 알린 일을 또 알리지 않는다.
        if self._seen is None:
            self._seen = now
            return []
        kills = new_kills(self._seen, now)
        self._seen = now
        for unit, count in kills:
            session = pane_guard.session_of_unit(unit)
            logger.warning("pane 메모리 상한(%s)에 걸려 프로세스 %d개를 멈췄습니다: %s",
                           pane_guard.MEMORY_MAX, count, unit)
            if session and self._notify:
                await self._notify(session, count)
        return kills

    async def _loop(self) -> None:
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception as e:                           # noqa: BLE001
                logger.warning("pane 칸막이 감시 오류: %s", e)
            await asyncio.sleep(self._interval)

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        if self._task is None:
            return
        self._task.cancel()
        try:
            await self._task
        except (asyncio.CancelledError, Exception):          # noqa: BLE001
            pass
        self._task = None


async def _notify(session_id: str, count: int) -> None:
    from sse_broadcast import _broadcast_sse
    from tmux_manager import tmux_manager
    _broadcast_sse({
        "type": "paneMemoryLimit",
        "sessionId": session_id,
        "killed": count,
        "limit": pane_guard.MEMORY_MAX,
    })
    # 화면을 보고 있는 사람에게는 그 pane 의 상태줄에도 남긴다.
    await tmux_manager._run(
        "display-message", "-d", "8000", "-t", f"={session_id}:",
        f"메모리 상한 {pane_guard.MEMORY_MAX} 를 넘어 이 pane 의 가장 큰 프로세스를 멈췄습니다",
        check=False,
    )


pane_guard_watcher = PaneGuardWatcher(notify=_notify)
