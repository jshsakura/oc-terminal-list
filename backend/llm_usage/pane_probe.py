"""Data mutation: NONE - 100% read-only."""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import sqlite3
import subprocess
import time
from pathlib import Path

OUTPUT_MARKER = "ITL_LLM_PANE_JSON\n"
MAX_LOG_BYTES = 2 * 1024 * 1024
THREAD_ID = re.compile(r"^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")
AGENTS = {"codex": "Codex", "claude": "Claude Code", "gemini": "Gemini CLI", "opencode": "OpenCode",
          "grok": "Grok"}
SESSION_ID = re.compile(r"^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")
OPENCODE_ID = re.compile(r"^ses_[0-9A-Za-z]{8,64}$")
MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024
STATUS_FOOTER_LINES = 12
WEEK_MINUTES = 10080
FIVE_HOUR_MINUTES = 300


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(value) and value >= 0 else None


def read_events(path: Path):
    with path.open("rb") as stream:
        size = path.stat().st_size
        offset = max(0, size - MAX_LOG_BYTES)
        stream.seek(offset)
        if offset:
            stream.readline()
        for raw in stream:
            if len(raw) > MAX_LOG_BYTES:
                continue
            try:
                event = json.loads(raw)
            except (ValueError, UnicodeError):
                continue
            if isinstance(event, dict):
                yield event


def summarize(path: Path, row: dict) -> dict:
    result = {"thread_id": row["id"], "model": row.get("model"), "effort": row.get("reasoning_effort"),
              "input_tokens": None, "output_tokens": None, "context_tokens": None,
              "context_window": None, "limits": [], "updated_at": None, "limits_updated_at": None}
    for event in read_events(path):
        payload = event.get("payload")
        if not isinstance(payload, dict):
            continue
        if event.get("type") == "turn_context":
            for source, target in [("model", "model"), ("effort", "effort")]:
                value = payload.get(source)
                if isinstance(value, str):
                    result[target] = value[:160]
        if event.get("type") != "event_msg" or payload.get("type") != "token_count":
            continue
        info = payload.get("info")
        if isinstance(info, dict):
            total = info.get("total_token_usage") or {}
            last = info.get("last_token_usage") or {}
            if isinstance(total, dict) and isinstance(last, dict):
                result.update(input_tokens=number(total.get("input_tokens")),
                              output_tokens=number(total.get("output_tokens")),
                              context_tokens=number(last.get("total_tokens")),
                              context_window=number(info.get("model_context_window")),
                              updated_at=event.get("timestamp"))
        rates = payload.get("rate_limits")
        if isinstance(rates, dict):
            limits = []
            for key in ("primary", "secondary"):
                window = rates.get(key)
                if not isinstance(window, dict):
                    continue
                used = number(window.get("used_percent"))
                minutes = number(window.get("window_minutes"))
                if used is None or not minutes:
                    continue
                limits.append({"window_minutes": minutes, "remaining_percent": max(0, 100 - used),
                               "resets_at": number(window.get("resets_at"))})
            result.update(limits=limits, limits_updated_at=event.get("timestamp"))
    return result


def find_agent(pane_pid: int, proc_root: Path = Path("/proc")) -> dict | None:
    if not proc_root.is_dir():
        raise OSError("Process information unavailable")
    children = {}
    parents = {}
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text().rsplit(")", 1)[1].split()
            children.setdefault(int(stat[1]), []).append(int(entry.name))
            parents[int(entry.name)] = int(stat[1])
        except (OSError, ValueError, IndexError):
            continue
    pending = [(pane_pid, 0)]
    found = []
    seen = set()
    while pending and len(seen) < 512:
        pid, depth = pending.pop()
        if pid in seen:
            continue
        seen.add(pid)
        proc = proc_root / str(pid)
        try:
            argv = [v.decode(errors="replace") for v in (proc / "cmdline").read_bytes().split(b"\0") if v]
            name = Path(argv[0]).name if argv else ""
            wrapper = name in {"node", "nodejs"}
            if wrapper and len(argv) > 1:
                name = Path(argv[1]).name.removesuffix(".js")
            if name in AGENTS and "app-server" not in argv[1:3]:
                found.append({"pid": pid, "agent": AGENTS[name], "depth": depth,
                              "cwd": os.readlink(proc / "cwd")})
                if not wrapper:
                    continue
            pending.extend((child, depth + 1) for child in children.get(pid, []))
        except OSError:
            continue
    if not found:
        return None
    ancestors = set()
    for item in found:
        pid = parents.get(item["pid"])
        visited = set()
        while pid and pid not in visited:
            ancestors.add(pid)
            visited.add(pid)
            pid = parents.get(pid)
    found = [item for item in found if item["pid"] not in ancestors]
    if len(found) != 1:
        raise OSError("Multiple agent processes")
    return found[0]


def process_env(pid: int) -> dict:
    values = {}
    for entry in Path(f"/proc/{pid}/environ").read_bytes().split(b"\0"):
        key, _, value = entry.partition(b"=")
        values[os.fsdecode(key)] = os.fsdecode(value)
    return values


def agent_home(pid: int, override: str, *home_parts: str) -> Path:
    """The agent's state directory as the agent itself resolves it (from its own environment)."""
    env = process_env(pid)
    if env.get(override):
        return Path(env[override]).resolve()
    if env.get("HOME"):
        return Path(env["HOME"]).resolve().joinpath(*home_parts)
    raise OSError("Agent home unavailable")


def codex_home(pid: int) -> Path:
    return agent_home(pid, "CODEX_HOME", ".codex")


def candidates(home: Path, cwd: str) -> list[dict]:
    database = home / "state_5.sqlite"
    if not database.is_file():
        return []
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=1) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        deadline = time.monotonic() + 2
        conn.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        columns = {row[1] for row in conn.execute("PRAGMA table_info(threads)")}
        order = "updated_at_ms" if "updated_at_ms" in columns else "updated_at"
        rows = conn.execute(
            "SELECT id, rollout_path, model, reasoning_effort, updated_at FROM threads "
            "WHERE archived=0 AND cwd=? AND source IN ('cli', 'vscode') "
            f"ORDER BY {order} DESC LIMIT 10", (cwd,),
        ).fetchall()
        return [dict(row) for row in rows]


def safe_rollout(home: Path, raw: str) -> Path:
    path = Path(raw).resolve()
    if not path.is_relative_to((home / "sessions").resolve()) or path.suffix != ".jsonl":
        raise ValueError("Invalid rollout path")
    return path


def titled_session(home: Path, cwd: str, pane_title: str) -> dict | None:
    title = re.sub(r"^[⠀-⣿]\s+", "", pane_title).strip()
    suffix = f" | {Path(cwd).name or cwd}"
    database = home / "state_5.sqlite"
    if not title.endswith(suffix) or not database.is_file():
        return None
    name = title[:-len(suffix)]
    if not name:
        return None
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=1) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        deadline = time.monotonic() + 2
        conn.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        if "name" not in {row[1] for row in conn.execute("PRAGMA table_info(threads)")}:
            return None
        rows = conn.execute(
            "SELECT id, rollout_path, model, reasoning_effort, updated_at FROM threads "
            "WHERE archived=0 AND cwd=? AND name=? AND source IN ('cli', 'vscode') LIMIT 2", (cwd, name),
        ).fetchall()
        return dict(rows[0]) if len(rows) == 1 else None


def open_rollout(home: Path, pid: int) -> Path | None:
    paths = set()
    for fd in Path(f"/proc/{pid}/fd").iterdir():
        try:
            path = safe_rollout(home, os.readlink(fd))
            if path.is_file():
                paths.add(path)
        except (OSError, ValueError):
            continue
    return next(iter(paths)) if len(paths) == 1 else None


def blank_usage(thread_id: str) -> dict:
    return {"thread_id": thread_id, "model": None, "effort": None, "input_tokens": None,
            "output_tokens": None, "context_tokens": None, "context_window": None,
            "limits": [], "updated_at": None, "limits_updated_at": None}


def iso_time(value):
    """Trim sub-millisecond digits: browsers reject nanosecond ISO strings."""
    if not isinstance(value, str):
        return None
    return re.sub(r"(\.\d{3})\d+", r"\1", value)[:64]


def text(value, limit: int = 160):
    return value[:limit] if isinstance(value, str) and value else None


def total(*values):
    present = [number(value) for value in values if number(value) is not None]
    return sum(present) if present else None


def inside(base: Path, path: Path) -> bool:
    return path.resolve().is_relative_to(base.resolve())


# --- Claude Code: ~/.claude/sessions/<pid>.json names the live session ---------------------

def claude_transcript(home: Path, pid: int) -> tuple[str, Path] | None:
    meta = json.loads((home / "sessions" / f"{pid}.json").read_text())
    session_id = meta.get("sessionId") if isinstance(meta, dict) else None
    if meta.get("pid") != pid or not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
        return None
    projects = home / "projects"
    paths = [path for path in projects.glob(f"*/{session_id}.jsonl") if path.is_file() and inside(projects, path)]
    if not paths:
        return None
    return session_id, max(paths, key=lambda path: path.stat().st_mtime)


def summarize_claude(path: Path, session_id: str) -> dict:
    if path.stat().st_size > MAX_TRANSCRIPT_BYTES:
        raise ValueError("Transcript too large")
    result = blank_usage(session_id)
    seen = set()
    input_sum = output_sum = 0
    with path.open("rb") as stream:
        for raw in stream:
            if b'"usage"' not in raw or b'"assistant"' not in raw:
                continue
            try:
                event = json.loads(raw)
            except (ValueError, UnicodeError):
                continue
            message = event.get("message") if isinstance(event, dict) else None
            if event.get("type") != "assistant" or not isinstance(message, dict):
                continue
            usage = message.get("usage")
            if not isinstance(usage, dict):
                continue
            key = (message.get("id"), event.get("requestId"))
            if key != (None, None) and key in seen:
                continue
            seen.add(key)
            prompt = total(usage.get("input_tokens"), usage.get("cache_read_input_tokens"),
                           usage.get("cache_creation_input_tokens")) or 0
            output = number(usage.get("output_tokens")) or 0
            input_sum += prompt
            output_sum += output
            result.update(context_tokens=prompt + output, updated_at=iso_time(event.get("timestamp")))
            if text(message.get("model")) and message["model"] != "<synthetic>":
                result["model"] = text(message["model"])
    if seen:
        result.update(input_tokens=input_sum, output_tokens=output_sum)
    return result


def claude_usage(agent: dict) -> dict | None:
    home = agent_home(agent["pid"], "CLAUDE_CONFIG_DIR", ".claude")
    found = claude_transcript(home, agent["pid"])
    return summarize_claude(found[1], found[0]) if found else None


# --- OpenCode: the newest top-level session in this cwd since the process started ----------

def process_started_ms(pid: int) -> int:
    ticks = int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19])
    boot = next(int(line.split()[1]) for line in Path("/proc/stat").read_text().splitlines()
                if line.startswith("btime "))
    return int((boot + ticks / os.sysconf("SC_CLK_TCK")) * 1000)


def opencode_home(pid: int) -> Path:
    env = process_env(pid)
    if env.get("XDG_DATA_HOME"):
        return Path(env["XDG_DATA_HOME"]).resolve() / "opencode"
    if env.get("HOME"):
        return Path(env["HOME"]).resolve() / ".local" / "share" / "opencode"
    raise OSError("Agent home unavailable")


def summarize_opencode(database: Path, cwd: str, since_ms: int) -> dict | None:
    if not database.is_file():
        return None
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=1) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        deadline = time.monotonic() + 2
        conn.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        row = conn.execute(
            "SELECT id, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, "
            "time_updated FROM session WHERE directory=? AND parent_id IS NULL AND time_archived IS NULL "
            "AND time_updated>=? ORDER BY time_updated DESC LIMIT 1", (cwd, since_ms),
        ).fetchone()
        if not row or not OPENCODE_ID.fullmatch(row["id"]):
            return None
        result = blank_usage(row["id"])
        result.update(
            input_tokens=total(row["tokens_input"], row["tokens_cache_read"], row["tokens_cache_write"]),
            output_tokens=total(row["tokens_output"], row["tokens_reasoning"]),
            updated_at=number(row["time_updated"]),
        )
        for (raw,) in conn.execute("SELECT data FROM message WHERE session_id=? ORDER BY time_created DESC LIMIT 20",
                                   (row["id"],)):
            try:
                message = json.loads(raw)
            except (ValueError, TypeError):
                continue
            tokens = message.get("tokens") if isinstance(message, dict) else None
            if message.get("role") != "assistant" or not isinstance(tokens, dict):
                continue
            cache = tokens.get("cache") if isinstance(tokens.get("cache"), dict) else {}
            context = total(tokens.get("input"), tokens.get("output"), cache.get("read"), cache.get("write"))
            result["model"] = result["model"] or text(message.get("modelID"))
            result["provider"] = result.get("provider") or text(message.get("providerID"))
            result["effort"] = result["effort"] or text(message.get("variant"))
            if context:
                result["context_tokens"] = context
                break
        return result


def iso_epoch(value) -> float | None:
    if not isinstance(value, str):
        return None
    try:
        from datetime import datetime
        return datetime.fromisoformat(re.sub(r"(\.\d{6})\d+", r"\1", value).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


QUOTA_WINDOWS = {"5h": FIVE_HOUR_MINUTES, "1d": 1440, "daily": 1440, "7d": WEEK_MINUTES,
                 "week": WEEK_MINUTES, "weekly": WEEK_MINUTES, "monthly": 43200}


def opencode_quota(cache: Path, provider: str | None, since_ms: int, now: float) -> tuple[list[dict], str | None]:
    """Limits from the opencode-quota plugin, which rewrites this cache from inside the
    running TUI every few minutes — the same live figure its sidebar shows.

    Only a record written after this OpenCode process started counts: anything older was
    left by another run and nothing is refreshing it. A window past its reset is dropped.
    """
    limits, updated = [], None
    if not provider:
        return limits, updated
    for path in sorted((cache / "quota-provider-state").glob("*.json")):
        data = read_json(path)
        owner, stamp = data.get("providerId"), number(data.get("timestamp"))
        result = data.get("result") if isinstance(data.get("result"), dict) else {}
        if not isinstance(owner, str) or not provider.startswith(owner) or not stamp or stamp < since_ms:
            continue
        for entry in result.get("entries") or []:
            if not isinstance(entry, dict):
                continue
            window = QUOTA_WINDOWS.get(str(entry.get("label", "")).rstrip(":").strip().lower())
            remaining = number(entry.get("percentRemaining"))
            resets = iso_epoch(entry.get("resetTimeIso"))
            if window and remaining is not None and remaining <= 100 and resets and resets > now:
                limits.append({"window_minutes": window, "remaining_percent": remaining, "resets_at": resets})
                updated = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(stamp / 1000))
    return limits, updated


def opencode_usage(agent: dict) -> dict | None:
    home = opencode_home(agent["pid"])
    started = process_started_ms(agent["pid"])
    usage = summarize_opencode(home / "opencode.db", agent["cwd"], started)
    if not usage:
        return None
    env = process_env(agent["pid"])
    base = Path(env["XDG_CACHE_HOME"]) if env.get("XDG_CACHE_HOME") else Path(env.get("HOME", "/")) / ".cache"
    limits, updated = opencode_quota(base / "opencode", usage.pop("provider", None), started, time.time())
    return {**usage, "limits": limits, "limits_updated_at": updated}


# --- Grok: active_sessions.json maps the live pid to its session directory ------------------

def grok_session_dir(home: Path, pid: int) -> tuple[str, Path] | None:
    registry = json.loads((home / "active_sessions.json").read_text())
    rows = registry.get("sessions") if isinstance(registry, dict) else registry
    matches = [row for row in rows or [] if isinstance(row, dict) and row.get("pid") == pid]
    if len(matches) != 1:
        return None
    session_id = matches[0].get("session_id")
    if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
        return None
    sessions = home / "sessions"
    paths = [path for path in sessions.glob(f"*/{session_id}") if path.is_dir() and inside(sessions, path)]
    return (session_id, paths[0]) if len(paths) == 1 else None


def read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def summarize_grok(directory: Path, session_id: str) -> dict:
    result = blank_usage(session_id)
    usage = read_json(directory / "usage.json").get("session")
    signals = read_json(directory / "signals.json")
    summary = read_json(directory / "summary.json")
    if isinstance(usage, dict):
        result.update(input_tokens=number(usage.get("inputTokens")), output_tokens=number(usage.get("outputTokens")))
        result["model"] = text(usage.get("primaryModelId"))
    result.update(context_tokens=number(signals.get("contextTokensUsed")),
                  context_window=number(signals.get("contextWindowTokens")))
    result["model"] = text(summary.get("current_model_id")) or result["model"]
    result["effort"] = text(summary.get("reasoning_effort"))
    result["updated_at"] = iso_time(summary.get("updated_at"))
    return result


def grok_limits(log: Path, now: float) -> tuple[list[dict], str | None]:
    """Grok re-fetches its billing period while it runs and logs it: credit use and when
    the period ends. The latest line is taken; a period that has already ended is dropped."""
    if not log.is_file():
        return [], None
    found = None
    for event in read_events(log):
        if event.get("msg") == "billing: fetched credits config":
            found = event
    config = ((found or {}).get("ctx") or {}).get("config") if found else None
    if not isinstance(config, dict):
        return [], None
    used = number(config.get("creditUsagePercent"))
    period = config.get("currentPeriod") if isinstance(config.get("currentPeriod"), dict) else {}
    window = {"USAGE_PERIOD_TYPE_WEEKLY": WEEK_MINUTES, "USAGE_PERIOD_TYPE_DAILY": 1440}.get(period.get("type"))
    resets = iso_epoch(period.get("end"))
    if used is None or used > 100 or not window or not resets or resets <= now:
        return [], None
    return [{"window_minutes": window, "remaining_percent": 100 - used, "resets_at": resets}], iso_time(found.get("ts"))


def grok_usage(agent: dict) -> dict | None:
    home = agent_home(agent["pid"], "GROK_HOME", ".grok")
    found = grok_session_dir(home, agent["pid"])
    if not found:
        return None
    limits, updated = grok_limits(home / "logs" / "unified.jsonl", time.time())
    return {**summarize_grok(found[1], found[0]), "limits": limits, "limits_updated_at": updated}


READERS = {"Claude Code": claude_usage, "OpenCode": opencode_usage, "Grok": grok_usage}


def inspect_other(agent: dict, base: dict, current_only: bool) -> dict:
    reader = READERS.get(agent["agent"])
    if not reader:
        return {**base, "status": "unsupported"}
    try:
        usage = reader(agent)
    except FileNotFoundError:
        usage = None
    if usage:
        return {**base, "status": "ready", "match": "process", "usage": usage}
    return {**base, "status": "session_unmatched" if current_only else "unavailable"}


def inspect_pane(pane_pid: int, thread_id: str | None = None, expected_pid: int | None = None,
                 pane_title: str = "", current_only: bool = False) -> dict:
    try:
        agent = find_agent(pane_pid)
        if not agent:
            return {"status": "no_agent"}
        base = {"agent": agent["agent"], "process_id": agent["pid"]}
        if agent["agent"] != "Codex":
            return inspect_other(agent, base, current_only)
        home = codex_home(agent["pid"])
        rows = candidates(home, agent["cwd"])
        visible_rows = [{key: row[key] for key in ("id", "model", "updated_at")} for row in rows]
        base["sessions"] = visible_rows
        direct = open_rollout(home, agent["pid"])
        if direct:
            matches = [row for row in rows if safe_rollout(home, row["rollout_path"]) == direct]
            if len(matches) == 1:
                return {**base, "status": "ready", "match": "process", "usage": summarize(direct, matches[0])}
        current = titled_session(home, agent["cwd"], pane_title)
        if current:
            path = safe_rollout(home, current["rollout_path"])
            return {**base, "status": "ready", "match": "title", "usage": summarize(path, current)}
        if current_only:
            return {"agent": base["agent"], "process_id": base["process_id"], "status": "session_unmatched"}
        if thread_id and expected_pid == agent["pid"]:
            row = next((item for item in rows if item["id"] == thread_id), None)
            if not row:
                return {**base, "status": "session_unavailable"}
            path = safe_rollout(home, row["rollout_path"])
            return {**base, "status": "ready", "match": "selected", "usage": summarize(path, row)}
        return {**base, "status": "select_session" if rows else "unavailable"}
    except (OSError, sqlite3.Error, ValueError):
        return {"status": "unavailable"}


CLAUDE_LIMIT = r"(?<![\w.]){label}\s?(\d{{1,3}})%\s?(?:\((\d+d)?(\d+h)?(\d+m)?\))?"


def footer(screen: str) -> list[str]:
    return screen.splitlines()[-STATUS_FOOTER_LINES:]


def codex_screen_limits(screen: str) -> list[dict] | None:
    matches = []
    for line in footer(screen):
        match = re.fullmatch(
            r"\s*GPT-\S+[^\n]* · Context \d+% used · [^\n]* · weekly (\d{1,3})% left(?: · [^\n]*)?\s*",
            line, re.IGNORECASE,
        )
        if match and 0 <= int(match[1]) <= 100:
            matches.append(int(match[1]))
    if len(matches) != 1:
        return None
    return [{"window_minutes": WEEK_MINUTES, "remaining_percent": matches[0], "resets_at": None}]


def countdown(match: re.Match, now: float) -> float | None:
    parts = [int(group[:-1]) if group else 0 for group in match.groups()[1:]]
    if not any(match.groups()[1:]):
        return None
    days, hours, minutes = parts
    return now + days * 86400 + hours * 3600 + minutes * 60


def claude_screen_limits(screen: str, now: float) -> list[dict] | None:
    """Claude Code keeps no rate-limit record on disk; only its status line shows 5h/7d use.

    Both windows must appear on one footer line, and only one such line may exist, so a
    stray "5h 10%" in program output is never read as a limit.
    """
    found = []
    for line in footer(screen):
        five = re.search(CLAUDE_LIMIT.format(label="5h"), line)
        week = re.search(CLAUDE_LIMIT.format(label="7d"), line)
        if five and week:
            found.append((five, week))
    if len(found) != 1:
        return None
    limits = []
    for match, minutes in zip(found[0], (FIVE_HOUR_MINUTES, WEEK_MINUTES)):
        used = int(match[1])
        if used > 100:
            return None
        limits.append({"window_minutes": minutes, "remaining_percent": 100 - used,
                       "resets_at": countdown(match, now)})
    return limits


def apply_status_limit(result: dict, screen: str) -> dict:
    if result.get("status") != "ready" or result.get("match") not in {"process", "title"}:
        return result
    agent = result.get("agent")
    if agent == "Codex":
        limits = codex_screen_limits(screen)
    elif agent == "Claude Code":
        limits = claude_screen_limits(screen, time.time())
    else:
        return result
    if not limits:
        return result
    replaced = {limit["window_minutes"] for limit in limits}
    usage = dict(result["usage"])
    usage["limits"] = [dict(limit) for limit in usage.get("limits", []) if limit.get("window_minutes") not in replaced]
    usage["limits"].extend(limits)
    usage["limits_updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    usage["limits_source"] = "terminal_status"
    return {**result, "usage": usage}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--session", required=True)
    parser.add_argument("--thread")
    parser.add_argument("--process", type=int)
    parser.add_argument("--current-only", action="store_true")
    args = parser.parse_args()
    if args.thread and not THREAD_ID.fullmatch(args.thread):
        raise ValueError("Invalid thread id")
    proc = subprocess.run(
        ["tmux", "display-message", "-p", "-t", f"={args.session}:", "#{pane_pid}\t#{pane_title}"],
        capture_output=True, text=True, timeout=3, check=False,
    )
    pid, _, title = proc.stdout.rstrip("\n").partition("\t")
    if proc.returncode or not pid.isdigit():
        result = {"status": "no_terminal"}
    else:
        result = inspect_pane(int(pid), args.thread, args.process, title, args.current_only)
        if result.get("status") == "ready" and result.get("match") in {"process", "title"}:
            screen = subprocess.run(
                ["tmux", "capture-pane", "-p", "-J", "-t", f"={args.session}:"],
                capture_output=True, text=True, timeout=3, check=False,
            )
            if screen.returncode == 0:
                result = apply_status_limit(result, screen.stdout)
    print(OUTPUT_MARKER + json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
