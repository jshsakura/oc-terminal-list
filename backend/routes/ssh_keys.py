"""SSH 개인키 보관 — 등록/수정/삭제.

개인키·패스프레이즈는 vault 로 암호화해 저장하고, 목록 응답에는 절대 싣지 않는다.
복호화하는 곳은 둘이다. 접속 시점의 resolve_host_secrets 와, 주인이 키 파일을 되받는 다운로드.
"""
from __future__ import annotations

import logging
import re
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from _deps import get_auth_manager, verify_auth_token
from models import SshKeyCreateRequest, SshKeyDownloadRequest, SshKeyUpdateRequest
from rate_limit import check_rate_limit
from sqlite_storage import storage
from vault import decrypt_str, encrypt_str

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/ssh-keys", tags=["ssh-keys"])

DEFAULT_DOWNLOAD_NAME = "ssh-key"
# 본인 확인 추측을 막는다. 성공한 다운로드도 한 번으로 센다.
DOWNLOAD_MAX_ATTEMPTS = 5
DOWNLOAD_WINDOW_SECONDS = 300
_UNSAFE_FILENAME_CHARS = re.compile(r"[^\w.-]+")


def _download_filename(key_name: str) -> str:
    """키 이름을 파일 이름으로 쓴다. 경로 구분자와 공백은 밑줄로 바꾸고 앞뒤 점은 뗀다."""
    cleaned = _UNSAFE_FILENAME_CHARS.sub("_", key_name or "").strip("._")
    return cleaned or DEFAULT_DOWNLOAD_NAME


async def _confirm_identity(username: str, request: SshKeyDownloadRequest) -> None:
    """비밀번호를 다시 받고, OTP 를 켠 계정은 코드까지 받는다. 틀리면 401."""
    auth = get_auth_manager()
    if auth is None:
        raise HTTPException(status_code=500, detail="인증 시스템이 초기화되지 않았습니다")
    check_rate_limit(
        f"ssh-key-download:user:{username}",
        max_attempts=DOWNLOAD_MAX_ATTEMPTS,
        window_seconds=DOWNLOAD_WINDOW_SECONDS,
    )
    if not await auth.verify_admin(username, request.password):
        logger.warning("ssh key download: 비밀번호 불일치 user=%s", username)
        raise HTTPException(status_code=401, detail="비밀번호가 올바르지 않습니다")
    if not await auth.is_otp_enabled():
        return
    if not request.otp_code or not await auth.verify_otp_code(username, request.otp_code):
        logger.warning("ssh key download: OTP 불일치 user=%s", username)
        raise HTTPException(status_code=401, detail="OTP 코드가 올바르지 않습니다")


@router.get("")
async def list_ssh_keys(username: str = Depends(verify_auth_token)):
    return {"items": await storage.list_ssh_keys(username)}


@router.post("")
async def create_ssh_key(request: SshKeyCreateRequest, username: str = Depends(verify_auth_token)):
    import uuid
    key_id = str(uuid.uuid4())
    private_key_enc = encrypt_str(request.private_key)
    if private_key_enc is None:
        raise HTTPException(status_code=400, detail="개인키가 비어있습니다")
    passphrase_enc = encrypt_str(request.passphrase) if request.passphrase else None
    await storage.create_ssh_key(
        key_id=key_id,
        username=username,
        name=request.name,
        public_key=request.public_key,
        private_key_enc=private_key_enc,
        passphrase_enc=passphrase_enc,
    )
    return {"id": key_id, "name": request.name, "status": "created"}


@router.put("/{key_id}")
async def update_ssh_key(
    key_id: str,
    request: SshKeyUpdateRequest,
    username: str = Depends(verify_auth_token),
):
    private_key_enc = encrypt_str(request.private_key) if request.private_key else None
    passphrase_enc = encrypt_str(request.passphrase) if request.passphrase else None
    ok = await storage.update_ssh_key(
        key_id=key_id,
        username=username,
        name=request.name,
        public_key=request.public_key,
        private_key_enc=private_key_enc,
        passphrase_enc=passphrase_enc,
        clear_passphrase=request.clear_passphrase,
    )
    if not ok:
        raise HTTPException(status_code=404, detail="키를 찾을 수 없거나 변경할 내용이 없습니다")
    return {"id": key_id, "status": "updated"}


@router.delete("/{key_id}")
async def delete_ssh_key(key_id: str, username: str = Depends(verify_auth_token)):
    ok = await storage.delete_ssh_key(key_id, username)
    if not ok:
        raise HTTPException(status_code=404, detail="키를 찾을 수 없습니다")
    return {"id": key_id, "status": "deleted"}


@router.post("/{key_id}/download")
async def download_ssh_key(
    key_id: str,
    request: SshKeyDownloadRequest,
    username: str = Depends(verify_auth_token),
):
    """본인 확인을 다시 거친 뒤 저장한 개인 키를 파일로 돌려준다. 패스프레이즈는 싣지 않는다.

    로그인 세션만으로는 내주지 않는다. 세션을 훔친 쪽이 키까지 들고 가면 안 된다.
    """
    await _confirm_identity(username, request)
    row = await storage.get_ssh_key(key_id, username)
    if row is None:
        raise HTTPException(status_code=404, detail="키를 찾을 수 없습니다")
    private_key = decrypt_str(row["private_key_enc"])
    if not private_key:
        logger.error("ssh key download: 복호화 실패 id=%s user=%s", key_id, username)
        raise HTTPException(status_code=500, detail="저장된 키를 복호화하지 못했습니다")
    logger.info("ssh key download: id=%s user=%s", key_id, username)
    filename = _download_filename(row["name"])
    return Response(
        # OpenSSH 는 끝에 개행이 없는 키 파일을 읽지 못한다.
        content=private_key.rstrip("\n") + "\n",
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )
