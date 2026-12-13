"""Pane → backend channel. **No new port, no new credential.**

An agent inside a pane needs a way to talk to this backend so it can reach a pane on
another tab. That pane may sit on somebody else's machine, and the moment a token or SSH
key lands there, any code running on that machine can read it — that is the one thing
this design refuses to do.

So instead of opening a new path we use the one that already exists: the pane's PTY
output already flows to this backend over an authenticated channel. The agent prints one
marker line and the bridge picks it up. What the sender holds is its own address, the
text, and the pane's key — none of which is a secret of any value elsewhere.

    __ITL_SEND__ {"to": "1.2", "text": "build done", "key": "<pane key>", "n": "<nonce>"}

⚠️ **The line is not erased.** Cutting bytes out of the middle of a stream breaks the
terminal renderer (and at chunk boundaries you would cut half of it). Leaving it visible
is also the honest choice — the user sees what went out.

🔐 **The line is data the pane produced.** Any code — and any *output* — in the pane can
print it, so:
  - **The key must match the pane** (itl_key). Without this, a `curl`ed page or a `cat`ed
    file that happens to contain a marker types — and submits — a command into another
    pane of the user, possibly on another host. Code inside the pane can read the key;
    bytes merely printed through the pane cannot know it.
  - **An identical line is delivered once.** The agent's own transcript contains the
    line it printed; `cat`ing that transcript would replay every send. The per-send nonce
    keeps legitimate repeats distinct.
  - `to` is folded to the address shape only. The sender is **resolved by the backend
    from the session** — trusting a self-declared sender makes impersonation free.
  - Length and rate caps: two panes answering each other is an infinite loop.
  - Delivery targets are **this user's panes only** (the address book is per user).
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
from collections import OrderedDict
from pathlib import Path

import itl_key

logger = logging.getLogger(__name__)

MARKER = "__ITL_SEND__"
MARKER_BYTES = MARKER.encode("ascii")

#: 붙어 있지 않은 팬의 통로 — tmux 사용자 옵션. 표식과 **같은 JSON** 을 담는다.
#: 이름을 바꾸면 `cli/itl` 과 `agent_status_watcher.PANE_FORMAT` 도 같이 바꿔야 한다.
OUTBOX_OPTION = "@itl_outbox"

#: Cap on one marker line. Longer lines are dropped — this is also what keeps a stream
#: with no newline from growing the carry buffer forever.
MAX_LINE_CHARS = 16384

#: Sends one pane may make inside the window. Cuts the answer-each-other loop.
RATE_WINDOW_SEC = 10.0
RATE_MAX_SENDS = 5

#: Recently seen lines remembered for replay suppression. Bounded; shared by every
#: scanner in the process, because a reconnect makes a new scanner and tmux's attach
#: redraw can re-emit a marker line that is still on screen.
#:
#: ⚠️ **Persisted across restarts.** tmux sessions outlive the backend, and so does the
#: marker line sitting on a pane's screen. A process-local set forgets it on restart, and
#: the first re-attach (or a scroll through copy-mode) redraws that line into a fresh
#: scanner — which delivers it again. The digests are appended to a small file under
#: `data/` (`ITL_SEEN_PATH` overrides; tests point it at tmp).
SEEN_MAX = 1024
_seen: OrderedDict[str, None] = OrderedDict()
_seen_loaded = False
_PROJECT_ROOT = Path(__file__).resolve().parent.parent
_DEFAULT_SEEN_PATH = _PROJECT_ROOT / "data" / ".itl-seen"


def _seen_path() -> Path:
    return Path(os.getenv("ITL_SEEN_PATH") or _DEFAULT_SEEN_PATH)


def _load_seen() -> None:
    """Read the persisted digests once per process. Missing or unreadable → empty."""
    global _seen_loaded
    if _seen_loaded:
        return
    _seen_loaded = True
    try:
        lines = _seen_path().read_text(encoding="utf-8").split()
    except FileNotFoundError:
        return
    except Exception as e:                                   # noqa: BLE001
        logger.warning("itl seen-set unreadable (%s): %s", _seen_path(), e)
        return
    for digest in lines[-SEEN_MAX:]:
        _seen[digest] = None


def _persist_seen(digest: str) -> None:
    """Append one digest; rewrite the file when it has grown past twice the cap.

    Best effort — a full disk must not stop delivery, and the in-memory set still
    protects this process.
    """
    path = _seen_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(digest + "\n")
        if path.stat().st_size > (len(digest) + 1) * SEEN_MAX * 2:
            path.write_text("".join(d + "\n" for d in _seen), encoding="utf-8")
    except Exception as e:                                   # noqa: BLE001
        logger.debug("itl seen-set not persisted: %s", e)


def reset_seen_for_tests() -> None:
    global _seen_loaded
    _seen.clear()
    _seen_loaded = False

#: Address shape (`tab.pane`) — the only thing this channel can deliver to.
ADDR_RE = re.compile(r"^\d+\.\d+$")
#: Bytes that would break a typed line or move the cursor. A line feed typed into a
#: shell *is* Enter, which would void the agent-only Enter rule downstream.
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
#: One "key mismatch" warning per scanner per this many seconds — a cat'ed file with a
#: million forged lines must not become a million log lines.
MISMATCH_LOG_INTERVAL_SEC = 30.0


def _marker_prefix_tail(buf: bytes) -> bytes:
    """Longest suffix of `buf` that is a prefix of the marker. At most 11 bytes.

    A marker split across two PTY reads has to survive. Anything else in a binary
    stream (a video, a `cat` of a file) must not.
    """
    if not buf:
        return b""
    tail = buf[-len(MARKER_BYTES) + 1:]
    for size in range(len(tail), 0, -1):
        piece = tail[-size:]
        if MARKER_BYTES.startswith(piece):
            return piece
    return b""


class SentinelScanner:
    """PTY bytes → marker messages. **Survives chunk boundaries.**

    This repo deliberately avoids PTY scanning for status detection (spinners redraw the
    title 10–12×/s, so scanning itself was the load). Here it is different — sends happen
    at human frequency, and the work is finding one marker.

    ⚠️ The scanner sits on the output pump, which runs on the event loop. Decoding every
    byte of a large video (or any binary flood) into text and splitting it into lines
    stalls that loop and can exhaust memory. Bytes are searched for the marker. Only a
    line that actually contains it is decoded, and only up to `MAX_LINE_CHARS`.

    `expected_key` is the key the pane was given (itl_key). Until it is set, every
    marker is dropped and logged — a scanner with no key must never deliver.
    """

    def __init__(self, expected_key: str | None = None) -> None:
        self._carry = b""
        self._hits: list[float] = []
        self._last_mismatch_log = 0.0
        self.expected_key = expected_key

    def set_key(self, expected_key: str | None) -> None:
        self.expected_key = expected_key

    def _rate_ok(self, now: float) -> bool:
        self._hits = [t for t in self._hits if now - t < RATE_WINDOW_SEC]
        if len(self._hits) >= RATE_MAX_SENDS:
            return False
        self._hits.append(now)
        return True

    @staticmethod
    def _seen_before(line: str) -> bool:
        _load_seen()
        digest = hashlib.sha256(line.encode("utf-8", errors="replace")).hexdigest()
        if digest in _seen:
            return True
        _seen[digest] = None
        while len(_seen) > SEEN_MAX:
            _seen.popitem(last=False)
        _persist_seen(digest)
        return False

    def _log_mismatch(self, now: float, to: str) -> None:
        if now - self._last_mismatch_log < MISMATCH_LOG_INTERVAL_SEC:
            return
        self._last_mismatch_log = now
        logger.warning("itl sentinel rejected — key mismatch (to=%s)", to)

    def feed_safe(self, data: bytes) -> list[dict]:
        """`feed`, but **never raises.** This is what the output pumps call: an
        exception there closes the pane (or drops the chunk from the screen), and a
        line any web page can print must not have that power."""
        try:
            return self.feed(data)
        except Exception as e:  # noqa: BLE001
            logger.warning("itl scanner error: %s", e)
            return []

    def _accept(self, line: str, now: float) -> dict | None:
        # The marker is searched anywhere in the line, not at column 0: an agent
        # TUI (Claude Code, codex) prints tool output indented inside its own box.
        # Column anchoring would break the main use case; the key is the defense.
        idx = line.find(MARKER)
        if idx < 0:
            return None
        if len(line) > MAX_LINE_CHARS:
            logger.info("itl sentinel dropped — line too long")
            return None
        payload = line[idx + len(MARKER):]
        msg = parse_sentinel(payload)
        if not msg:
            return None
        if not itl_key.matches(self.expected_key, msg.get("key")):
            # Not silent: this is the signature of a reflected marker (or a pane
            # that has no key yet), and both are worth seeing in the log.
            self._log_mismatch(now, msg["to"])
            return None
        if self._seen_before(payload.strip()):
            logger.info("itl sentinel dropped — replay (to=%s)", msg["to"])
            return None
        if not self._rate_ok(now):
            # ⚠️ Not silent. A pane stuck in a loop is only visible in the log.
            logger.warning("itl sentinel rate-limited (>%d/%ss)",
                           RATE_MAX_SENDS, RATE_WINDOW_SEC)
            return None
        delivery = {"to": msg["to"], "text": msg["text"], "n": msg.get("n")}
        if msg.get("submit") is False:
            delivery["submit"] = False
        if msg.get("receipt") is True:
            delivery["receipt"] = True
        return delivery

    def feed(self, data: bytes) -> list[dict]:
        """Feed bytes; get back only **complete** marker messages.

        A partial line is carried to the next call — PTY reads are not line-aligned.
        Bulk output that does not contain the marker is not decoded.
        """
        if not data:
            return []
        # Carry is at most one unfinished marker line. A video chunk with nothing
        # held over must not be copied again on top of the caller's buffer.
        buf = self._carry + data if self._carry else data
        self._carry = b""
        out: list[dict] = []
        now = time.monotonic()
        cursor = 0
        while True:
            idx = buf.find(MARKER_BYTES, cursor)
            if idx < 0:
                self._carry = _marker_prefix_tail(buf[cursor:])
                break
            line_start = buf.rfind(b"\n", 0, idx) + 1
            line_end = buf.find(b"\n", idx)
            if line_end < 0:
                partial = buf[line_start:]
                # An unfinished line is kept only while it can still become one
                # marker. Past the cap it is dropped, same as a finished long line.
                self._carry = partial if len(partial) <= MAX_LINE_CHARS else _marker_prefix_tail(partial)
                break
            cursor = line_end + 1
            if line_end - line_start > MAX_LINE_CHARS:
                logger.info("itl sentinel dropped — line too long")
                continue
            try:
                line = buf[line_start:line_end].decode("utf-8", errors="replace")
            except Exception:
                continue
            delivery = self._accept(line, now)
            if delivery is not None:
                out.append(delivery)
        return out


def parse_outbox(payload: str) -> dict | None:
    """`parse_sentinel` for a payload read back from the tmux outbox option.

    ⚠️ tmux runs `$NAME` expansion on the command that stores the outbox, so an older
    `itl` that wrote `$` raw left `\\$` behind, which is not valid JSON, and the message
    was dropped (a `$request_time` in the text was enough). The current CLI writes `$` as
    `\\u0024`; this retry keeps copies already installed on hosts working.
    """
    return parse_sentinel(payload) or (
        parse_sentinel(payload.replace("\\$", "$")) if "\\$" in payload else None)


def parse_sentinel(payload: str) -> dict | None:
    """JSON after the marker → `{"to", "text", "key"}`. Wrong shape → **silently None**.

    Shouting errors at ordinary output (logs, source code) that happens to contain the
    marker would be noise. `key` is passed through untouched for the scanner to check;
    a line without one parses but can never be delivered.
    """
    try:
        data = json.loads(payload.strip())
    except (ValueError, TypeError):
        return None
    if not isinstance(data, dict):
        return None
    to = data.get("to")
    text = data.get("text")
    if not isinstance(to, str) or not isinstance(text, str):
        return None
    to, text = to.strip(), text.strip()
    if not to or not text:
        return None
    # `to` must already look like an address (that is all the router accepts, and it
    # is what ends up in log lines). Interior control characters in `text` are cut out,
    # not merely stripped at the ends: a line feed typed into a pane is Enter.
    if not ADDR_RE.match(to):
        return None
    text = CONTROL_RE.sub(" ", text).strip()
    if not text:
        return None
    key = data.get("key")
    nonce = data.get("n")
    # Shape only. Whether that tab exists is re-counted right before delivery
    # (numbers shift when panes close).
    result = {
        "to": to,
        "text": text,
        "key": key if isinstance(key, str) else None,
        # 같은 것을 두 통로로 받을 수 있어(표식 + 우편함) 라우터가 이걸로 접는다.
        "n": nonce if isinstance(nonce, str) else None,
    }
    if data.get("submit") is False:
        result["submit"] = False
    if data.get("receipt") is True:
        result["receipt"] = True
    return result
