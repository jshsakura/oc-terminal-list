"""저장한 SSH 개인 키를 주인이 다시 내려받는다. 세션만으로는 안 되고 본인 확인을 한 번 더 거친다."""
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

import rate_limit
from models import SshKeyDownloadRequest
from routes import ssh_keys as ssh_keys_route
from vault import encrypt_str

PASSWORD = "correct horse"
OTP_CODE = "123456"


@pytest.fixture(autouse=True)
def _fresh_rate_limit():
    rate_limit._buckets.clear()
    yield
    rate_limit._buckets.clear()


def _auth(otp_enabled: bool = False) -> SimpleNamespace:
    async def verify_admin(username: str, password: str) -> bool:
        return password == PASSWORD

    async def verify_otp_code(username: str, code: str) -> bool:
        return code == OTP_CODE

    return SimpleNamespace(
        verify_admin=verify_admin,
        verify_otp_code=verify_otp_code,
        is_otp_enabled=AsyncMock(return_value=otp_enabled),
    )

PEM = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"


def _stored(name: str = "laptop", private_key: str = PEM) -> dict:
    return {
        "id": "k1",
        "name": name,
        "public_key": None,
        "private_key_enc": encrypt_str(private_key),
        "passphrase_enc": encrypt_str("hunter2"),
    }


async def _download(
    row: dict | None,
    username: str = "alice",
    password: str = PASSWORD,
    otp_code: str | None = None,
    otp_enabled: bool = False,
):
    get_key = AsyncMock(return_value=row)
    request = SshKeyDownloadRequest(password=password, otp_code=otp_code)
    with (
        patch.object(ssh_keys_route.storage, "get_ssh_key", get_key),
        patch.object(ssh_keys_route, "get_auth_manager", lambda: _auth(otp_enabled)),
    ):
        response = await ssh_keys_route.download_ssh_key("k1", request, username=username)
    return response, get_key


@pytest.mark.asyncio
async def test_download_with_a_wrong_password_is_refused_before_the_key_is_read() -> None:
    get_key = AsyncMock(return_value=_stored())
    request = SshKeyDownloadRequest(password="guess")
    with (
        patch.object(ssh_keys_route.storage, "get_ssh_key", get_key),
        patch.object(ssh_keys_route, "get_auth_manager", lambda: _auth()),
        pytest.raises(HTTPException) as raised,
    ):
        await ssh_keys_route.download_ssh_key("k1", request, username="alice")

    assert raised.value.status_code == 401
    get_key.assert_not_awaited()


@pytest.mark.asyncio
async def test_download_needs_the_otp_code_when_otp_is_on() -> None:
    with pytest.raises(HTTPException) as missing:
        await _download(_stored(), otp_enabled=True)
    with pytest.raises(HTTPException) as wrong:
        await _download(_stored(), otp_enabled=True, otp_code="000000")
    response, _ = await _download(_stored(), otp_enabled=True, otp_code=OTP_CODE)

    assert missing.value.status_code == 401
    assert wrong.value.status_code == 401
    assert response.body.decode() == PEM + "\n"


@pytest.mark.asyncio
async def test_download_guesses_are_rate_limited_per_user() -> None:
    statuses = []
    for _ in range(ssh_keys_route.DOWNLOAD_MAX_ATTEMPTS + 1):
        with pytest.raises(HTTPException) as raised:
            await _download(_stored(), password="guess")
        statuses.append(raised.value.status_code)

    assert statuses[-1] == 429
    assert set(statuses[:-1]) == {401}


@pytest.mark.asyncio
async def test_download_returns_the_private_key_as_an_attachment() -> None:
    response, get_key = await _download(_stored())

    assert response.body.decode() == PEM + "\n"
    assert response.headers["content-disposition"] == "attachment; filename*=UTF-8''laptop"
    get_key.assert_awaited_once_with("k1", "alice")


@pytest.mark.asyncio
async def test_download_is_never_cached_and_never_carries_the_passphrase() -> None:
    response, _ = await _download(_stored())

    assert response.headers["cache-control"] == "no-store"
    assert "hunter2" not in response.body.decode()


@pytest.mark.asyncio
async def test_download_keeps_a_single_trailing_newline() -> None:
    response, _ = await _download(_stored(private_key=PEM + "\n\n"))

    assert response.body.decode() == PEM + "\n"


@pytest.mark.asyncio
async def test_download_filename_cannot_carry_a_path() -> None:
    response, _ = await _download(_stored(name="../내 키/id rsa"))

    disposition = response.headers["content-disposition"]
    assert "/" not in disposition.split("''", 1)[1]
    assert ".." not in disposition


@pytest.mark.asyncio
async def test_download_falls_back_to_a_default_filename() -> None:
    response, _ = await _download(_stored(name="///"))

    assert response.headers["content-disposition"].endswith("''ssh-key")


@pytest.mark.asyncio
async def test_download_of_another_users_key_is_not_found() -> None:
    with pytest.raises(HTTPException) as raised:
        await _download(None, username="mallory")

    assert raised.value.status_code == 404


@pytest.mark.asyncio
async def test_download_reports_a_key_the_vault_cannot_decrypt() -> None:
    row = {**_stored(), "private_key_enc": "not-a-fernet-token"}

    with pytest.raises(HTTPException) as raised:
        await _download(row)

    assert raised.value.status_code == 500
