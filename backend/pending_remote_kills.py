"""호스트가 꺼져 있어 못 지운 원격 세션을, 호스트가 돌아오면 마저 지운다.

탭 닫기는 호스트가 응답하지 않아도 끝나야 한다(`routes/hosts.kill_host_tmux` 가 그때
세션을 `pending_remote_kills` 표에 적는다). 이 루프가 그 표를 주기적으로 다시 시도한다.

- 연결이 또 안 되면 그대로 둔다. 다음 차례에 다시 본다.
- 붙어 있는 세션은 지우지 않고 표에서 뺀다. 누군가 다시 열어 쓰고 있다는 뜻이다.
- 호스트가 지워졌거나 오래(`MAX_AGE_SEC`) 못 지웠으면 표에서 뺀다. 영원히 붙잡지 않는다.
"""
from __future__ import annotations

import asyncio
import logging
import time

logger = logging.getLogger(__name__)

#: 꺼진 호스트에 다시 물어보는 간격. 연결 시도마다 상한(15초)이 걸리므로 잦을 이유가 없다.
INTERVAL_SEC = 60.0
#: 이보다 오래 못 지운 것은 포기한다. 그 사이 호스트를 지웠거나 다시 깔았을 것이다.
MAX_AGE_SEC = 7 * 24 * 3600


async def retry_once(storage=None, kill=None, now=None) -> int:
    """대기열을 한 번 훑는다. 지운(또는 뺀) 개수를 돌려준다."""
    from host_manager import HostConnectError
    import host_tmux
    if storage is None:
        from sqlite_storage import storage as default_storage
        storage = default_storage
    if kill is None:
        from routes.hosts import kill_session_on_host
        kill = kill_session_on_host
    now_ms = int((now if now is not None else time.time()) * 1000)

    settled = 0
    for item in await storage.list_pending_kills():
        host_id, session = item["host_id"], item["session"]
        host = await storage.get_host(host_id, item["username"])
        expired = now_ms - int(item["queued_at"]) > MAX_AGE_SEC * 1000
        if not host or expired:
            await storage.drop_pending_kill(host_id, session)
            settled += 1
            continue
        try:
            await kill(host, item["username"], session, allow_attached=False)
        except HostConnectError:
            continue                                        # 아직 꺼져 있다
        except host_tmux.SessionInUseError:
            logger.info("미뤄 둔 세션 종료 취소: %s/%s 를 누군가 쓰고 있습니다", host_id, session)
        except Exception as e:                              # noqa: BLE001
            logger.warning("미뤄 둔 세션 종료 실패 (%s/%s): %s", host_id, session, e)
            continue
        else:
            logger.info("미뤄 둔 세션을 지웠습니다: %s/%s", host_id, session)
        await storage.drop_pending_kill(host_id, session)
        settled += 1
    return settled


class PendingKillRetrier:
    def __init__(self, retry=None, interval=INTERVAL_SEC):
        self._retry = retry or retry_once
        self._interval = interval
        self._task: asyncio.Task | None = None

    async def _loop(self) -> None:
        while True:
            try:
                await self._retry()
            except asyncio.CancelledError:
                raise
            except Exception as e:                           # noqa: BLE001
                logger.warning("미뤄 둔 세션 종료 루프 오류: %s", e)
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


pending_kill_retrier = PendingKillRetrier()
