"""호스트가 꺼져 있어 못 지운 원격 세션의 대기열.

탭을 닫는 순간 호스트가 응답하지 않으면 원격 tmux 세션을 지울 방법이 없다. 예전에는
그 실패를 사용자에게 오류로 돌려줬고, 세션은 호스트가 돌아온 뒤 "이어할 수 있는 세션" 에
고아로 다시 나타났다. 닫는 것 자체는 사용자의 뜻이므로, 지우는 일은 여기 적어 두고
호스트가 돌아오면 `pending_remote_kills` 가 마저 끝낸다.
"""
from __future__ import annotations

import asyncio
import time


class PendingKillMixin:
    async def queue_pending_kill(self, username: str, host_id: str, session: str) -> None:
        now_ms = int(time.time() * 1000)

        def _put():
            conn = self._get_connection()
            try:
                conn.execute(
                    """
                    INSERT INTO pending_remote_kills (username, host_id, session, queued_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(host_id, session) DO UPDATE SET queued_at = excluded.queued_at
                    """,
                    (username, host_id, session, now_ms),
                )
                conn.commit()
            finally:
                self._release_connection(conn)
        await asyncio.to_thread(_put)

    async def list_pending_kills(self) -> list[dict]:
        def _list():
            conn = self._get_connection()
            try:
                rows = conn.execute(
                    "SELECT username, host_id, session, queued_at FROM pending_remote_kills"
                    " ORDER BY queued_at",
                ).fetchall()
            finally:
                self._release_connection(conn)
            return [
                {"username": r[0], "host_id": r[1], "session": r[2], "queued_at": r[3]}
                for r in rows
            ]
        return await asyncio.to_thread(_list)

    async def drop_pending_kill(self, host_id: str, session: str) -> None:
        def _drop():
            conn = self._get_connection()
            try:
                conn.execute(
                    "DELETE FROM pending_remote_kills WHERE host_id = ? AND session = ?",
                    (host_id, session),
                )
                conn.commit()
            finally:
                self._release_connection(conn)
        await asyncio.to_thread(_drop)
