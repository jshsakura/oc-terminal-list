"""SSH 호스트 관리 — CRUD/정렬 + 원격 tmux 세션 점검·정리.

원격 tmux 조회는 SSH 왕복이 500ms~2s 라 cache 를 끼고 돈다. 호스트를 고치면
invalidate_host 로 즉시 무효화해야 UI 가 옛 세션 목록을 물지 않는다.
호스트의 파일(SFTP)은 routes/host_files.py, git 은 routes/host_git.py.
"""
from __future__ import annotations

import asyncio
import logging
import os

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel

import host_tmux
import multiplexer as mux
import session_tombstones
from _deps import verify_auth_token
from cache import cache, invalidate_host, key_host_tmux_clients, key_host_tmux_sessions
from host_manager import resolve_host_secrets
from models import HostUpsertRequest
from remote_platform import PLATFORM_PROBE, classify_platform
from sqlite_storage import storage
from ssh_pool import ssh_pool
from vault import encrypt_str
from ws_clients import _client_identity_payload

logger = logging.getLogger(__name__)

router = APIRouter(tags=["hosts"])

# tmux 세션 목록 캐시 TTL(초). 성공과 실패를 따로 두는 이유는 `_fetch_host_tmux_sessions`
# 의 주석 참고 — 실패를 캐시하지 않으면 꺼진 호스트 하나가 홈 화면을 열 때마다
# SSH connect timeout(15초) 만큼 통째로 붙잡는다.
# 붙어 있는 세션을 지우려 할 때의 문구. **두 경로가 같은 말을 해야 한다** — 사용자에게는
# 리모트로 갔는지 SSH 로 갔는지가 보이지 않는데, 문구가 다르면 다른 고장으로 읽힌다.
SESSION_IN_USE_DETAIL = (
    "지금 사용 중인 세션입니다. 그 터미널을 먼저 닫으면 목록에서도 사라집니다."
)

HOST_TMUX_CACHE_TTL_SEC = 60
HOST_TMUX_ERROR_TTL_SEC = 30
# 여러 호스트를 한 번에 볼 때의 **전체** 마감. 살아 있는 호스트는 1초 안에 답하므로,
# 여기 걸리는 것은 꺼졌거나 아픈 호스트다 — 그것 하나 때문에 화면 전체가 기다릴 이유가 없다.
BATCH_TMUX_DEADLINE_SEC = float(os.getenv("BATCH_TMUX_DEADLINE_SEC", "6"))
SSH_KILL_COMMAND_TIMEOUT_SEC = float(os.getenv("SSH_KILL_COMMAND_TIMEOUT_SEC", "15"))


@router.get("/api/hosts")
async def list_hosts(username: str = Depends(verify_auth_token)):
    return {"items": await storage.list_hosts(username)}


def _host_payload_to_fields(req: HostUpsertRequest) -> dict:
    # 새 클라이언트는 multiplexer 를 보내고, 옛 클라이언트는 use_remote_tmux 만 보낸다.
    choice = mux.normalize(
        req.multiplexer,
        fallback=mux.DEFAULT if req.use_remote_tmux else mux.NONE,
    )
    fields = {
        "name": req.name,
        "hostname": req.hostname,
        "port": int(req.port or 22),
        "ssh_user": req.ssh_user,
        "auth_method": req.auth_method,
        "key_id": req.key_id,
        "color_index": int(req.color_index or 0),
        "group_name": req.group_name,
        # 두 칸을 함께 쓴다. `multiplexer` 가 진짜 값이고, `use_remote_tmux` 는 이 행을
        # 읽는 옛 코드/옛 클라이언트가 최소한 "영속이냐" 는 맞게 보도록 파생시켜 둔다.
        "multiplexer": choice,
        "use_remote_tmux": 1 if mux.persists(choice) else 0,
        "remote_tmux_session": req.remote_tmux_session or "mobile",
        "start_path": (req.start_path or "").strip() or None,
        "icon": (req.icon or "").strip() or None,
        "theme": (req.theme or "").strip() or None,
    }
    if req.auth_method == "password" and req.password:
        fields["password_enc"] = encrypt_str(req.password)
    return fields


@router.post("/api/hosts")
async def create_host(request: HostUpsertRequest, username: str = Depends(verify_auth_token)):
    import uuid
    host_id = str(uuid.uuid4())
    fields = _host_payload_to_fields(request)
    await storage.upsert_host(host_id, username, **fields)
    return {"id": host_id, "status": "created"}


@router.patch("/api/hosts/{host_id}")
async def update_host(host_id: str, request: HostUpsertRequest, username: str = Depends(verify_auth_token)):
    existing = await storage.get_host(host_id, username)
    if not existing:
        raise HTTPException(status_code=404, detail="호스트를 찾을 수 없습니다")
    fields = _host_payload_to_fields(request)
    await storage.upsert_host(host_id, username, **fields)
    return {"id": host_id, "status": "updated"}


class HostReorderRequest(BaseModel):
    ids: list[str]


@router.post("/api/hosts/reorder")
async def reorder_hosts(request: HostReorderRequest, username: str = Depends(verify_auth_token)):
    """홈 카드 DnD 순서 영속. ids 리스트 순서대로 sort_index 0..N-1 부여."""
    await storage.reorder_hosts(username, request.ids)
    return {"status": "ok", "count": len(request.ids)}


class HostLastCwdRequest(BaseModel):
    cwd: str | None = None


@router.post("/api/hosts/{host_id}/last-cwd")
async def update_host_last_cwd(
    host_id: str,
    request: HostLastCwdRequest,
    username: str = Depends(verify_auth_token),
):
    """호스트의 마지막 cwd 명시적으로 설정. 폴더 픽커에서 경로 고른 직후 호출."""
    existing = await storage.get_host(host_id, username)
    if not existing:
        raise HTTPException(status_code=404, detail="호스트를 찾을 수 없습니다")
    await storage.update_host_last_cwd(host_id, username, request.cwd)
    return {"id": host_id, "last_cwd": (request.cwd or "").strip() or None}


async def _stdout_of(awaitable) -> str:
    """asyncssh 결과의 stdout 을 문자열로. bytes/str 을 둘 다 받는다."""
    result = await awaitable
    out = result.stdout
    return out if isinstance(out, str) else (out or b"").decode("utf-8", errors="replace")


async def _run_ssh_command(conn, command: str) -> str:
    return await _stdout_of(asyncio.wait_for(
        conn.run(command, check=False),
        timeout=SSH_KILL_COMMAND_TIMEOUT_SEC,
    ))


async def kill_session_on_host(
    host: dict, username: str, target_session: str, *, force: bool = False, allow_attached: bool = False,
) -> None:
    """호스트에서 tmux 세션 하나(또는 force 면 서버 전체)를 지운다.

    연결 자체가 안 되면 `HostConnectError` 가 그대로 올라간다. 호출부가 그것을
    "나중에 다시" 로 다룬다(라우트는 대기열에 넣고, 대기열은 다음 차례에 다시 본다).
    """
    from host_manager import CONN_CLOSE_TIMEOUT_SEC, open_connection
    key_record = None
    if host.get("auth_method") == "key" and host.get("key_id"):
        key_record = await storage.get_ssh_key(host["key_id"], username)
    secrets = resolve_host_secrets(host, key_record)
    cmd = "tmux kill-server 2>/dev/null; true" if force else host_tmux.kill_tmux_cmd(target_session, shell=True)

    # tailscale auth 면 일반 ssh open_connection 안 됨 → tailscale ssh exec
    if host.get("auth_method") == "tailscale":
        target = f"{host.get('ssh_user') or 'root'}@{host['hostname']}"

        async def _run_tailscale(one: str) -> str:
            proc = await asyncio.create_subprocess_exec(
                "tailscale", "ssh", target, one,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=10)
            return stdout.decode("utf-8", errors="replace")

        if not force and not allow_attached:
            await host_tmux.assert_not_attached(
                lambda: _run_tailscale(host_tmux.LIST_SSH_CMD), target_session)
        await _run_tailscale(cmd)
        return

    conn = await open_connection(
        host,
        private_key=secrets["private_key"],
        passphrase=secrets["passphrase"],
        password=secrets["password"],
    )
    try:
        # 목록과 kill 은 **같은 연결**에서 — 확인하려고 연결을 하나 더 열면
        # 이 엔드포인트가 느려진 원인(핸드셰이크)을 그대로 두 배로 만든다.
        if not force and not allow_attached:
            await host_tmux.assert_not_attached(
                lambda: _run_ssh_command(conn, host_tmux.LIST_SSH_CMD),
                target_session)
        await _run_ssh_command(conn, cmd)
    finally:
        conn.close()
        try:
            await asyncio.wait_for(conn.wait_closed(), timeout=CONN_CLOSE_TIMEOUT_SEC)
        except TimeoutError:
            pass


@router.post("/api/hosts/{host_id}/kill-tmux")
async def kill_host_tmux(
    host_id: str,
    force: bool = Query(False, description="true 면 tmux kill-server (전체 nuke)"),
    session: str | None = Query(None, description="특정 세션 이름 직접 지정 (예: mobile.2). 없으면 호스트 기본"),
    allow_attached: bool = Query(
        False,
        description="붙어 있는 세션도 죽인다. 세션 재시작·탭 닫기처럼 **그게 목적인** 곳만.",
    ),
    recreate: bool = Query(
        False,
        description="곧바로 다시 만들 것이다(세션 재시작). 무덤을 남기지 않는다.",
    ),
    username: str = Depends(verify_auth_token),
):
    """원격 tmux 세션 종료.

    - force=True: `tmux kill-server` (전체 nuke)
    - session 지정: 그 세션만 kill (분할 pane 의 자동 부여된 세션 정리용)
    - 둘 다 없으면 호스트의 기본 세션 kill

    ⚠️ **`recreate` 는 무덤을 남기지 않는다.** 무덤(`session_tombstones`)은 "사용자가
    지웠으니 되살리지 마라" 는 표다. 그런데 **세션 재시작은 정확히 그 되살리기가 목적**
    이다 — 죽이고, 재접속이 `create=1` 로 새로 만든다. 그런데도 표를 남기고 있어서
    그 재접속이 20초(`TOMBSTONE_TTL_SEC`) 동안 거절당했고, 거절은 `session-terminated`
    라 클라이언트에게는 "셸이 끝났다" 로 보인다. 그게 "원격 세션 재시작이 오래 걸린다"
    의 정체다(SSH 는 실측 0.34초로 범인이 아니었다).

    ⚠️ 이 저장소가 같은 가족의 사고를 네 번째 밟은 것이다: **우리가 죽인 것과 저절로
    죽은 것을 구별하지 못했다.** 구별은 의도를 아는 쪽(호출부)이 말해 주어야 한다.

    ⚠️ **붙어 있는 세션은 기본적으로 거절한다(409).** 붙어 있다는 건 쓰는 중이라는
    뜻이다. 사고 이력: 홈의 "이어할 수 있는 세션" 이 60초 캐시 위에서 판정하는 바람에
    쓰고 있던 세션이 목록에 남았고, 그걸 종료하자 **쓰던 세션이 같이 죽었다.**
    화면은 언제나 과거를 그리므로, 판정은 죽이기 직전에 여기서 한 번 더 한다.

    **리모트가 붙어 있으면 SSH 를 열지 않는다.** 예전에는 kill 마다 새 SSH 연결을
    맺었고(핸드셰이크+인증), 그게 "원격 세션 재시작이 오래 걸린다" 의 정체였다.
    이건 폴링이 아니라 사람이 누른 한 번이지만, 이미 열려 있는 소켓을 두고 새로
    연결할 이유는 없다.
    """
    from host_manager import DEFAULT_REMOTE_TMUX_SESSION, HostConnectError
    host = await storage.get_host(host_id, username)
    if not host:
        raise HTTPException(status_code=404, detail="호스트를 찾을 수 없습니다")
    # tmux 세션 조회/정리는 tmux 호스트에만 뜻이 있다. none 호스트에는 붙잡아 둔 세션이
    # 아예 없다.
    if mux.from_host_row(host) != mux.TMUX and not force:
        return {"id": host_id, "status": "skipped", "reason": "tmux not used"}

    target_session = (session or "").strip() or host.get("remote_tmux_session") or DEFAULT_REMOTE_TMUX_SESSION
    try:
        await kill_session_on_host(
            host, username, target_session, force=force, allow_attached=allow_attached)
    except host_tmux.SessionInUseError:
        raise HTTPException(status_code=409, detail=SESSION_IN_USE_DETAIL) from None
    except HostConnectError as e:
        if force or recreate:
            logger.error("kill-tmux failed (%s, force=%s, session=%s): %s", host_id, force, target_session, e)
            raise HTTPException(status_code=500, detail="tmux 세션 종료에 실패했습니다.") from e
        # ⚠️ **호스트가 꺼져 있어도 탭은 닫혀야 한다.** 닫기는 사용자의 뜻이고, 못 지운 세션은
        # 호스트가 돌아오면 `pending_remote_kills` 가 지운다. 예전엔 여기서 500 을 돌려줘
        # 클라이언트가 15초씩 네 번 다시 묻고 끝내 오류를 띄웠고, 세션은 고아로 남았다.
        await storage.queue_pending_kill(username, host_id, target_session)
        logger.info("kill-tmux deferred (%s, session=%s): %s", host_id, target_session, e)
        return {"id": host_id, "session": target_session, "status": "deferred"}
    except Exception as e:
        logger.error("kill-tmux failed (%s, force=%s, session=%s): %s", host_id, force, target_session, e)
        raise HTTPException(status_code=500, detail="tmux 세션 종료에 실패했습니다.") from e
    if not force:
        # 같은 세션이 대기열에 있었다면 이제 지웠으니 치운다.
        await storage.drop_pending_kill(host_id, target_session)
    if not force and not recreate:
        # ⚠️ **지우면 지워져야 한다.** 브리지는 세션이 사라진 것을 보면 `create=1` 로 다시
        # 만든다(호스트 재부팅 복구용). 사용자가 직접 지운 경우엔 그게 정반대로 작동해
        # 곧바로 되살아난다 — 표를 남겨 그 한 번을 막는다.
        #
        # `recreate` 면 표를 남기지 않는다. 재시작은 그 되살리기가 **목적**이라,
        # 표를 남기면 자기 재접속을 자기가 막는다.
        session_tombstones.mark_killed(host_id, target_session)
    await invalidate_host(host_id)  # 세션 목록·client 수 캐시 즉시 무효화
    await ssh_pool.invalidate(host_id)  # 풀의 살아있는 conn 도 끊어 새로 시작
    return {"id": host_id, "session": target_session, "status": "server_killed" if force else "killed"}


@router.get("/api/hosts/{host_id}/tmux-clients")
async def get_host_tmux_clients(
    request: Request,
    host_id: str,
    session: str = Query(..., description="원격 tmux 세션명"),
    client_id: str | None = Query(None),
    username: str = Depends(verify_auth_token),
):
    """원격 호스트의 특정 tmux 세션에 attach 된 클라이언트 수.
    takeover 프리플라이트 + 자동 재attach 폴링용. session 없으면 count=0 으로 통일.
    `tmux list-clients -t SESSION` 의 라인 수.
    여러 탭이 같은 세션을 polling 할 때 SSH 왕복을 줄이려고 5s TTL 캐시."""
    host = await storage.get_host(host_id, username)
    if not host:
        raise HTTPException(status_code=404, detail="호스트를 찾을 수 없습니다")

    cache_key = key_host_tmux_clients(host_id, session)
    cached = await cache.get(cache_key)
    if cached is not None:
        payload = dict(cached)
        payload.update(_client_identity_payload("host", f"{host_id}:{session}", client_id, request))
        return payload

    from host_common import force_shquote
    from host_manager import open_connection
    # Quote the whole exact tmux target. In zsh, a bare token starting with '='
    # triggers command-path expansion, so `-t =mobile-foo` can fail before tmux
    # runs. `'=mobile-foo'` works in sh/zsh and keeps tmux exact-match semantics.
    safe_session = force_shquote(f"={session}")
    # `=` prefix → exact match (suffix 매치 방지). exists 도 같이 내려 refresh-only 재연결에 사용.
    cmd = (
        f"if tmux has-session -t {safe_session} 2>/dev/null; then "
        f"echo __EXISTS__1; tmux list-clients -t {safe_session} 2>/dev/null | wc -l; "
        f"else echo __EXISTS__0; echo 0; fi"
    )

    try:
        if host.get("auth_method") == "tailscale":
            target = f"{host.get('ssh_user') or 'root'}@{host['hostname']}"
            proc = await asyncio.create_subprocess_exec(
                "tailscale", "ssh", target, cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, _stderr = await asyncio.wait_for(proc.communicate(), timeout=8)
            output = stdout.decode("utf-8", errors="replace")
        else:
            key_record = None
            if host.get("auth_method") == "key" and host.get("key_id"):
                key_record = await storage.get_ssh_key(host["key_id"], username)
            secrets = resolve_host_secrets(host, key_record)
            async def _opener():
                return await open_connection(
                    host,
                    private_key=secrets["private_key"],
                    passphrase=secrets["passphrase"],
                    password=secrets["password"],
                )
            result = await ssh_pool.run(host_id, _opener, cmd, check=False)
            output = (
                result.stdout
                if isinstance(result.stdout, str)
                else (result.stdout or b"").decode("utf-8", errors="replace")
            )
    except Exception as e:
        logger.warning("tmux-clients query failed (%s/%s): %s", host_id, session, e)
        # 실패 시 알 수 없음 — 0 으로 보내 프론트가 그냥 진행하게.
        payload = {"host_id": host_id, "session": session, "count": 0, "attached": False, "error": str(e)}
        payload.update(_client_identity_payload("host", f"{host_id}:{session}", client_id, request))
        return payload

    lines = (output or "0").strip().splitlines()
    exists = "__EXISTS__0" not in lines
    try:
        n = int(lines[-1])
    except (ValueError, IndexError):
        n = 0
    payload = {"host_id": host_id, "session": session, "exists": exists, "count": n, "attached": n > 0}
    await cache.set(cache_key, payload, ttl_seconds=1)
    payload = dict(payload)
    payload.update(_client_identity_payload("host", f"{host_id}:{session}", client_id, request))
    return payload


@router.get("/api/hosts/{host_id}/tmux-check")
async def check_host_tmux(
    host_id: str,
    username: str = Depends(verify_auth_token),
):
    """원격 호스트에 tmux 가 설치되어 있는지 사전 체크.
    설정 토글 전 프론트엔드에서 호출 → available=false 면 토글 차단/경고."""
    host = await storage.get_host(host_id, username)
    if not host:
        raise HTTPException(status_code=404, detail="호스트를 찾을 수 없습니다")

    # One probe answers both questions. `uname -s` runs first because a host that cannot
    # run it is not a POSIX host at all, and that is the more useful thing to report:
    # every remote feature here (tmux sessions, /tmp pastes, installs) assumes a POSIX
    # shell, and a Windows host used to fail one confusing symptom at a time.
    cmd = f"{PLATFORM_PROBE}; command -v tmux 2>/dev/null && echo YES || echo NO"
    try:
        if host.get("auth_method") == "tailscale":
            target = f"{host.get('ssh_user') or 'root'}@{host['hostname']}"
            proc = await asyncio.create_subprocess_exec(
                "tailscale", "ssh", target, cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=8)
            output = stdout.decode("utf-8", errors="replace")
        else:
            from host_manager import open_connection
            key_record = None
            if host.get("auth_method") == "key" and host.get("key_id"):
                key_record = await storage.get_ssh_key(host["key_id"], username)
            secrets = resolve_host_secrets(host, key_record)
            conn = await open_connection(
                host,
                private_key=secrets["private_key"],
                passphrase=secrets["passphrase"],
                password=secrets["password"],
            )
            try:
                result = await conn.run(cmd, check=False)
                output = (
                    result.stdout
                    if isinstance(result.stdout, str)
                    else (result.stdout or b"").decode("utf-8", errors="replace")
                )
            finally:
                conn.close()
                await conn.wait_closed()
    except Exception as e:
        logger.warning("tmux-check failed (%s): %s", host_id, e)
        return {"host_id": host_id, "available": False, "error": str(e)}

    available = "YES" in (output or "").strip()
    platform = classify_platform(output)
    # A host we could not classify keeps the old contract exactly — `platform` is extra
    # information, never a new way for this endpoint to say no.
    return {"host_id": host_id, "available": available, "platform": platform}


async def _fetch_host_tmux_sessions(host: dict, host_id: str, username: str, refresh: bool) -> dict:
    """단일 호스트 tmux 세션 목록 조회 — SSH + 캐시.

    성공: {"id": host_id, "sessions": [...]}
    실패: {"id": host_id, "sessions": [], "error": "..."}  — generic 메시지로 raw SSH 에러 미노출.

    ⚠️ **실패도 캐시한다**(더 짧게). 꺼진 호스트 하나가 조회 때마다 connect timeout(15초)을
    새로 태우면, batch 는 `gather` 라 그 15초가 응답 전체의 대기가 된다 — 홈의 "이어할 수
    있는 세션" 이 열 때마다 멈춰 서던 원인이 그것이었다.
    """
    cache_key = key_host_tmux_sessions(host_id)
    if not refresh:
        cached = await cache.get(cache_key)
        if cached is not None:
            return cached

    from host_manager import open_connection
    cmd = host_tmux.LIST_SSH_CMD

    try:
        if host.get("auth_method") == "tailscale":
            target = f"{host.get('ssh_user') or 'root'}@{host['hostname']}"
            proc = await asyncio.create_subprocess_exec(
                "tailscale", "ssh", target, cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, _stderr = await asyncio.wait_for(proc.communicate(), timeout=10)
            output = stdout.decode("utf-8", errors="replace")
        else:
            key_record = None
            if host.get("auth_method") == "key" and host.get("key_id"):
                key_record = await storage.get_ssh_key(host["key_id"], username)
            secrets = resolve_host_secrets(host, key_record)
            async def _opener():
                return await open_connection(
                    host,
                    private_key=secrets["private_key"],
                    passphrase=secrets["passphrase"],
                    password=secrets["password"],
                )
            result = await ssh_pool.run(host_id, _opener, cmd, check=False)
            output = (
                result.stdout
                if isinstance(result.stdout, str)
                else (result.stdout or b"").decode("utf-8", errors="replace")
            )
    except Exception as e:
        # 자세한 사유는 로그에만 — 응답에는 generic 메시지로 누출 방지.
        logger.warning("list-tmux-sessions failed (%s): %s", host_id, e)
        # 실패도 캐시한다(성공보다 짧게). 안 하면 꺼진 호스트가 조회 때마다 SSH
        # connect timeout(15초)을 새로 태우고, batch 는 gather 라 그 15초가 홈 화면
        # 전체의 대기 시간이 된다 — 실측으로 죽은 RPi 한 대가 "이어할 수 있는 세션"
        # 구획을 매번 15초씩 붙잡고 있었다. 호스트가 살아 돌아왔을 때의 대기는
        # `refresh=true`(새로고침 버튼)가 캐시를 무시하므로 사용자가 직접 푼다.
        payload = {"id": host_id, "sessions": [], "error": "원격 tmux 세션 조회 실패"}
        await cache.set(cache_key, payload, ttl_seconds=HOST_TMUX_ERROR_TTL_SEC)
        return payload

    # ⚠️ 파서는 리모트 경로와 **같은 것**을 쓴다. 예전에는 여기 손으로 쪼개는 코드가
    # 따로 있었고 칸 순서도 달랐다(name|created|attached) — 두 경로가 다른 포맷을 쓰면
    # 한쪽만 `attached` 를 잘못 읽어도 아무 데서도 안 터진다.
    payload = {"id": host_id, "sessions": host_tmux.parse_session_rows(output)}
    await cache.set(cache_key, payload, ttl_seconds=HOST_TMUX_CACHE_TTL_SEC)
    return payload


@router.get("/api/hosts/tmux-sessions/batch")
async def batch_host_tmux_sessions(
    ids: str = Query("", description="콤마 구분 host_id. 비면 tmux 를 쓰는 모든 호스트."),
    refresh: bool = Query(False, description="강제 새로고침 — 캐시 무시"),
    username: str = Depends(verify_auth_token),
):
    """N개 호스트 tmux 세션을 한 번에 — HomeSessions 의 N+1 호출 제거용.

    asyncio.gather 로 병렬 조회. 한 호스트 실패가 다른 호스트 결과를 막지 않음.
    """
    all_hosts = await storage.list_hosts(username)
    if ids.strip():
        wanted = {s.strip() for s in ids.split(",") if s.strip()}
        picked = [h for h in all_hosts if h.get("id") in wanted]
    else:
        picked = [h for h in all_hosts if mux.from_host_row(h) == mux.TMUX]
    if not picked:
        return {"items": []}

    # `list_hosts` deliberately omits `password_enc` — it is the row that goes out to the
    # browser. Connecting needs the full record, so re-read the ones we are about to dial.
    # Without this every password-auth host failed here with "비밀번호 인증인데 비밀번호가
    # 없음" while its terminal connected fine, because the single-host route reads
    # `get_host`. The home screen simply never listed resumable sessions for those hosts.
    full = await asyncio.gather(*[storage.get_host(h["id"], username) for h in picked])
    hosts = [f or h for f, h in zip(full, picked, strict=True)]

    # ⚠️ **가장 느린 호스트가 전체의 대기 시간이 된다.** gather 는 다 끝나야 돌아오므로,
    # 꺼진 호스트 하나가 "이어할 수 있는 세션" 구획을 통째로 붙잡는다(실측으로 겪은 그것).
    # 그래서 전체에 짧은 마감을 두고, 못 끝낸 것은 그때까지의 결과와 함께 오류로 돌려준다.
    # 오류는 캐시되므로(HOST_TMUX_ERROR_TTL_SEC) 다음 조회는 기다리지 않는다.
    tasks = {
        h["id"]: asyncio.ensure_future(
            _fetch_host_tmux_sessions(h, h["id"], username, refresh)
        )
        for h in hosts
    }
    done, pending = await asyncio.wait(tasks.values(), timeout=BATCH_TMUX_DEADLINE_SEC)
    for task in pending:
        task.cancel()      # 남겨 두면 아무도 안 보는 SSH 가 계속 돈다

    items: list[dict] = []
    for host_id, task in tasks.items():
        if task in pending:
            logger.info("batch tmux-sessions timed out (%s)", host_id)
            payload = {"id": host_id, "sessions": [], "error": "원격 tmux 세션 조회 실패"}
            # ⚠️ **여기서 실패를 캐시해야 한다.** `_fetch_host_tmux_sessions` 안의 캐시
            # 기록은 예외 경로에 있는데, 우리가 태스크를 취소하면 거기 도달하지 못한다 —
            # 그러면 열 때마다 마감(6초)을 처음부터 다시 태운다(실측: 두 번째 조회도 6초).
            await cache.set(key_host_tmux_sessions(host_id), payload,
                            ttl_seconds=HOST_TMUX_ERROR_TTL_SEC)
            items.append(payload)
            continue
        error = task.exception()
        if error is not None:
            logger.warning("batch tmux-sessions exception (%s): %s", host_id, error)
            items.append({"id": host_id, "sessions": [], "error": "원격 tmux 세션 조회 실패"})
        else:
            items.append(task.result())
    return {"items": items}


@router.get("/api/hosts/{host_id}/tmux-sessions")
async def list_host_tmux_sessions(
    host_id: str,
    refresh: bool = Query(False, description="강제 새로고침 — 캐시 무시"),
    username: str = Depends(verify_auth_token),
):
    """원격 tmux 서버의 세션 목록. 좀비 세션 청소용.

    SSH 왕복이 500ms~2s 라 60s TTL 로 캐시. 세션 kill/spawn 시 invalidate_host 로 즉시 무효화.
    여러 호스트 동시 조회는 /api/hosts/tmux-sessions/batch 사용.
    """
    host = await storage.get_host(host_id, username)
    if not host:
        raise HTTPException(status_code=404, detail="호스트를 찾을 수 없습니다")
    payload = await _fetch_host_tmux_sessions(host, host_id, username, refresh)
    if payload.get("error"):
        raise HTTPException(status_code=500, detail=payload["error"])
    return payload


@router.delete("/api/hosts/{host_id}")
async def delete_host(host_id: str, username: str = Depends(verify_auth_token)):
    ok = await storage.delete_host(host_id, username)
    if not ok:
        raise HTTPException(status_code=404, detail="호스트를 찾을 수 없습니다")
    # 사용량은 같이 지우지 않는다 — 지난달 비용이 삭제 한 번으로 증발하면 되돌릴 수 없다.
    # 은퇴 표시만 남기고 보관 기간(llm_usage.service.RETIRED_RETENTION_DAYS) 뒤 자동 정리,
    # 그 전에 지우고 싶으면 대시보드의 삭제 버튼이 즉시 처리한다.
    await storage.retire_llm_source(username, host_id)
    return {"id": host_id, "status": "deleted"}
