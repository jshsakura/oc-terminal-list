"""pane 마다 메모리 칸막이를 씌운다. 한 pane 이 폭주해도 그 pane 의 범인만 멈춘다.

사고(2026-12-14 06:56, a1): 한 pane 에서 돌던 테스트가 분당 50GB 씩 메모리를 먹었다.
로컬 pane 은 전부 `iterminallist.service` 한 cgroup 에 있었고, systemd-oomd 는 cgroup
단위로 죽이므로 **서비스를 통째로** 죽였다. 클로드 세션 73개 프로세스가 같이 날아갔다.

그래서 pane 하나를 사용자 systemd 의 scope 하나에 넣는다.

- `MemoryHigh` 를 넘으면 그 pane 만 느려진다(커널이 회수를 몰아친다).
- `MemoryMax` 를 넘으면 커널이 **그 scope 안에서** 가장 큰 프로세스 하나만 죽인다.
  셸과 클로드는 대개 살아남고, 서버와 다른 pane 은 아무 일도 겪지 않는다.
- pane 이 서비스 cgroup 밖으로 나가므로, oomd 가 서비스를 통째로 고를 일도 없다.

⚠️ tmux 3.4 는 libsystemd 로 pane 마다 scope 를 만들 줄 안다. 그런데 서비스 환경에
`XDG_RUNTIME_DIR` 와 버스 주소가 없어 **아무 말 없이 건너뛴다**(a1 실측). 그 길에 기대지
않고 여기서 직접 `systemd-run --user --scope` 로 감싼다.

⚠️ 칸막이를 못 씌워도 pane 은 열려야 한다. 버스가 없으면 감싸지 않고, 감싼 pane 이
바로 죽으면 `tmux_manager` 가 감싸지 않고 한 번 더 연다.
"""
from __future__ import annotations

import logging
import os
import pwd
import re
import secrets
import shutil

logger = logging.getLogger(__name__)

#: 끄려면 ITL_PANE_GUARD=0. 상한은 기계에 맞게 env 로 바꾼다(a1 은 RAM 24GB).
#: 클로드 세션 하나가 평소 1~2GB 라 6G 에서 느려지기 시작하면 폭주만 걸린다.
ENABLED = os.getenv("ITL_PANE_GUARD", "1") != "0"
MEMORY_HIGH = os.getenv("ITL_PANE_MEMORY_HIGH", "6G")
MEMORY_MAX = os.getenv("ITL_PANE_MEMORY_MAX", "8G")
SWAP_MAX = os.getenv("ITL_PANE_SWAP_MAX", "1G")

UNIT_PREFIX = "itl-pane-"
#: 감싼 pane 이 scope 에 들어갔는지 기다리는 상한. systemd-run 은 보통 0.1초 안에 끝난다.
CONFIRM_TIMEOUT_SEC = 2.0
_SAFE_ID = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
SYSTEMD_RUN = shutil.which("systemd-run")


def runtime_dir(uid: int | None = None) -> str:
    return f"/run/user/{os.getuid() if uid is None else uid}"


def available() -> bool:
    """칸막이를 씌울 수 있나. 꺼져 있거나 사용자 버스가 없으면 아니다."""
    return bool(ENABLED and SYSTEMD_RUN and os.path.exists(f"{runtime_dir()}/bus"))


def unit_name(session_id: str) -> str:
    """같은 세션을 다시 열 때 옛 scope 가 아직 남아 있어도 부딪히지 않게 꼬리를 붙인다."""
    return f"{UNIT_PREFIX}{session_id}-{secrets.token_hex(3)}.scope"


def session_of_unit(unit: str) -> str | None:
    """`itl-pane-<세션>-<꼬리>.scope` → 세션 이름."""
    if not unit.startswith(UNIT_PREFIX) or not unit.endswith(".scope"):
        return None
    core = unit[len(UNIT_PREFIX):-len(".scope")]
    session, sep, _tail = core.rpartition("-")
    return session if sep and session else None


def pid_is_guarded(pid: int) -> bool:
    try:
        with open(f"/proc/{pid}/cgroup", encoding="utf-8") as f:
            return f"/{UNIT_PREFIX}" in f.read()
    except OSError:
        return False


def login_shell() -> str:
    try:
        shell = pwd.getpwuid(os.getuid()).pw_shell
    except KeyError:
        shell = ""
    return shell if shell and os.access(shell, os.X_OK) else "/bin/sh"


def wrap(session_id: str, shell: str | None) -> list[str] | None:
    """tmux new-session 끝에 붙일 argv. 감쌀 수 없으면 None(예전처럼 연다).

    셸을 지정하지 않으면 tmux 가 하던 대로 사용자 셸을 로그인 셸로 띄운다.
    """
    if not available() or not _SAFE_ID.match(session_id or ""):
        return None
    command = [shell] if shell else [login_shell(), "-l"]
    rt = runtime_dir()
    return [
        "env", f"XDG_RUNTIME_DIR={rt}", f"DBUS_SESSION_BUS_ADDRESS=unix:path={rt}/bus",
        SYSTEMD_RUN, "--user", "--scope", "--collect", "--quiet",
        f"--unit={unit_name(session_id)}",
        f"--description=iTerminaLlist pane {session_id}",
        "-p", f"MemoryHigh={MEMORY_HIGH}",
        "-p", f"MemoryMax={MEMORY_MAX}",
        "-p", f"MemorySwapMax={SWAP_MAX}",
        "--", *command,
    ]
