# Terminal List — CLAUDE.md

Web-based multi-pane terminal manager. React (Vite) frontend + FastAPI backend. Two deployment modes:

- **Container** (recommended): `docker compose up -d`. Bundles app + Redis. Sandbox shell inside container; real host accessed as an SSH host (auto-registered if `secrets/ssh-key` is mounted).
- **Host systemd** (legacy): runs on the host directly with `KillMode=process` so tmux sessions survive backend restarts. Used during development on the maintainer's machine.

## Project layout

```
backend/        FastAPI app (main.py = 앱/미들웨어/lifespan/라우터 등록만)
backend/routes/ 도메인별 APIRouter — 새 엔드포인트는 여기 추가
frontend/src/   React + xterm.js UI (Vite, JSX)
frontend/src/components/   UI components
frontend/src/hooks/        Custom React hooks
deploy/         systemd unit file + local-deploy.sh (host install)
Dockerfile, compose.yml          container deployment (single image from GHCR)
shared/         Cross-stack single-source fixtures (agent-title cases read by both test suites)
secrets/        SSH key for bootstrap host (gitignored; .gitkeep only)
data/           SQLite DB + vault key (not committed)
workspace/      User file workspace (not committed)
```

## Deploy (container — recommended)

Two variants. Bridge network is the default; host network is the alternative for when you want the container to share the host's network namespace directly (no docker-proxy, sees Tailscale/private IPs as the host does).

```bash
# Bridge network (default — isolated, with bundled Redis):
docker compose up -d

# Host network (no port mapping, no docker-proxy, no bundled Redis):
docker compose -f compose.host.yml up -d

open http://localhost:38822
```

Register your SSH hosts through the UI ("Hosts" → add) — the standard path.

Bundle contents:
- `app` — backend + frontend (built into `backend/static` at image build time)
- `redis` — `redis:alpine` with AOF persistence, only reachable from `app` over the compose network

Volumes:
- `./data:/app/data` (bind) — SQLite DB + vault key, lives in repo's `data/`
- `./workspace:/workspace` (bind) — sandbox shell work files
- `oc-terminal-list-redis-data:/data` (named) — Redis AOF (separate UID, so named)

CI: `.github/workflows/ghcr-publish.yml` pushes `ghcr.io/jshsakura/oc-terminal-list:latest` on every `main` push.

Host auto-register (off by default, opt-in — see `backend/bootstrap.py`):
- Default: disabled. The standard path is registering hosts through the UI.
- Enable: set `BOOTSTRAP_HOST_ENABLE=1` and mount `./secrets:/app/secrets:ro` with `secrets/ssh-key`.
- Defaults when enabled: `host.docker.internal:22`, user `ubuntu`, auth=key, remote tmux ON.
- `BOOTSTRAP_HOST_*` env vars override defaults if needed.
- Idempotent — same-name host not re-created on subsequent boots.
- Caveat: re-running on every container restart can fight with tab-state restore (a renamed/deleted bootstrap host can be re-created with the default name), so prefer manual UI registration unless you understand the trade-off.

## Deploy (host systemd)

⚠️ **`deploy/local-deploy.sh` 는 저장소에 없다.** `.gitignore` 에 있는 메인테이너 기계
전용 스크립트라, **클론한 사람에게는 존재하지 않는 명령**이다. 아래 두 갈래를 구분할 것 —
예전에는 이 절이 그 스크립트만 가리켜서, 클론한 사람의 에이전트가 없는 파일을 실행하려다
막혔다.

### 누구에게나 통하는 방법 (클론한 저장소의 표준)

```bash
git pull
cd frontend && npm ci && npm run build && cd ..   # 프론트가 바뀌었으면
sudo systemctl restart iterminallist.service      # 백엔드/의존성이 바뀌었으면
```

**순서가 규칙이다: 프론트 빌드가 재시작보다 먼저.** 백엔드가 `backend/static` 을 그대로
서빙하므로, 재시작을 먼저 하면 낡은 번들을 그대로 다시 들고 뜬다.

⚠️ 프론트를 다시 빌드하면 **해시가 붙은 옛 청크가 지워진다**(`emptyOutDir: true`). 그때
열려 있던 브라우저 탭은 낡은 번들이라 필요한 순간에 404 를 맞고 자가 새로고침한다 —
[[feedback_batch_deploys_while_user_works]]. 사용자가 쓰는 중이라면 배포를 모아서 한 번에.

### 이 dev 박스에서만

메인테이너 기계에는 위 절차를 감싼 `deploy/local-deploy.sh` 가 있다(`--auto` 가 기본:
프론트를 빌드하고, backend/deploy 파일이 바뀌었을 때만 재시작). 그 기계에서는 그걸 쓴다 —
`--frontend-only` / `--restart` / `--status`. **다른 기계에서는 위의 표준 절차를 쓸 것.**

Service name: `iterminallist` (defined in `deploy/iterminallist.service` — 이건 배포된다).

Logs: `journalctl -u iterminallist.service -f`

## Dev mode (no systemd)

```bash
sudo systemctl stop iterminallist.service
python run.py        # starts backend (reload=true) + vite dev server together
```

When done: `sudo systemctl start iterminallist.service`

## Key env vars (.env)

| Var | Default | Purpose |
|-----|---------|---------|
| `APP_PORT` | `38822` | HTTP listen port |
| `WORKSPACE_ROOT` | see .env | Root path for file tree/terminal |
| `DB_PATH` | see .env | SQLite database path |
| `TMUX_SOCKET_NAME` | `iterminallist-app` | Isolated tmux socket |
| `REDIS_URL` | _(empty)_ | If set, `backend/cache.py` uses Redis; empty falls back to in-memory. This server runs `iterminallist-redis` (Docker, `redis:alpine`, 127.0.0.1:6379). |
| `AUTH_COOKIE_SECURE` | `auto` | Auth cookie `Secure` flag. `auto` = detect from request scheme; `1` = force Secure (set this when behind an HTTPS-terminating reverse proxy); `0` = force off. Plain-http host deploys must stay `auto`/`0` or login breaks. |
| `TRUST_PROXY_HEADERS` | `0` | Trust `X-Forwarded-*` (host/proto) — only enable behind a trusted proxy; affects cookie Secure detection and WebAuthn RP-ID. |

Do not put JWT or vault keys in `.env` — they are auto-managed.

## Notable backend endpoints (added 2026-07)

- `POST /api/terminal/paste-file` / `paste-image` — upload a file for the terminal, returns the path to insert. Takes an optional `host_id` form field; see the rule below.
- `GET /api/files/grep?q=` — ripgrep workspace content search (file explorer content-search toggle).
- Session REST endpoints (`/api/sessions/{id}/...`) enforce ownership via `_assert_session_owner` (same check as the WS route).
- `GET /api/hosts/{id}/files/raw?path=` — inline preview stream for **remote** files (the editor's `<img>`/`<video>`/pdf `<iframe>` bites it directly, so cookie auth is the primary path). Same bytes as `/files/download`; the difference is the browser *renders* them, and that difference is the whole rule: only media that is safe to render inline passes (`inline_media_type`), plus `nosniff`. **SVG and HTML are refused on purpose** — a remote host's file rendered as a same-origin document is XSS, so remote HTML preview stays unsupported in `FileEditor.jsx` while images/video/audio/pdf work exactly like local ones. A directory whose name ends in `.png` comes back from `open_download` as a zip; it is refused **and the stream is closed**, or the SFTP context leaks.

## 에디터 상태의 키는 **fileKey** 다 — path 가 아니다 (2026-08-25)

원격 파일을 열면 **에디터가 빈 화면**이었다. 읽기는 200 이고 내용도 왔는데 아무것도 안 그려졌다.

`FileEditor` 의 `fileStates` 는 전부 `activeFile`(= fileKey, 원격이면
`remote:<hostId>:<path>`)로 읽고 쓴다 — 저장·편집·닫기·diff 전부. 그런데 **`loadFile` 만**
`parseFileKey` 로 뜯은 `path` 로 저장했다.

- **로컬은 `fileKey === path` 라 우연히 맞는다.** 그래서 이 버그는 원격에서만 난다.
- 원격은 쓴 자리(`/home/u/a.py`)와 읽는 자리(`remote:h1:/home/u/a.py`)가 달라 영영 못 만난다
  → `content: ''` → 빈 화면.
- 게다가 "아직 안 읽었다"(`!fileStates[activeFile]`)가 **영원히 참**이라 5초마다 SSH 왕복을
  다시 태웠다. 로그에 5초 간격이 줄줄이 찍혀 있으면 이 병을 의심할 것.

⚠️ **일반화: 같은 상태를 두 이름으로 키잉하지 마라.** 한쪽이 다른 쪽의 접두사 없는 부분집합이면
테스트도 로컬 경로에서 통과한다 — 원격 경로 하나를 반드시 같이 테스트할 것.
`FileEditor.test.jsx` 의 "원격 텍스트 파일의 내용을 실제로 보여준다" 가 그 선이고, Monaco 목이
**value 를 실제로 그려야** 이 테스트가 의미를 갖는다(빈 목이면 빈 화면을 못 본다).

### 원격 파일 폴링은 로컬과 같은 주기일 수 없다

외부 변경 감시는 **폴 하나가 SSH/SFTP 왕복**이다. 로컬(5s)과 같은 값을 쓰면 파일 하나당
분당 12회가 그 호스트로, 공유 터널을 타고 나간다. 지금 원격은 **30초**이고, 탭이 보이지
않으면(`document.hidden`) 아예 멈춘다.

## 에디터 미리보기 — 무엇이 열리고 무엇이 안 열리나 (2026-08-11)

| 종류 | 어떻게 | 원격도 |
|---|---|---|
| 이미지·동영상·오디오·PDF | raw 엔드포인트로 브라우저가 직접 렌더 | O |
| xlsx·xlsm | 바이트를 받아 프론트에서 파싱 → 표(시트 탭) | O |
| csv·tsv | 이미 텍스트로 들어와 있으므로 내용에서 표를 파생(추가 요청 0) | O |
| html | 로컬만 — 원격 문서를 same-origin 으로 띄우면 XSS | X |
| svg | 로컬만 이미지, 원격은 텍스트(Monaco xml) — 위와 같은 이유 | 텍스트 |
| .xls·doc·ppt | **계속 차단**. 리더가 OOXML 전용이라 열어봐야 깨진다 | — |

- **xlsx 리더는 lazy chunk 다**(`xlsx-reader`, 16KB gz). eager `vendor` 에 섞이면 전원이
  시작 로드에서 받는다 — vite `manualChunks` 에 prettier·noVNC 와 같은 이유로 따로 뺐다.
- 바이트는 `/files/raw` 가 아니라 **download 라우트**로 받는다. raw 는 *인라인 렌더* 경로라
  미디어만 통과시키는 게 규칙이고, 여기선 우리 파서가 읽을 바이트만 필요하다.
- 파싱은 메인 스레드다 → **크기 상한(12MB)** 을 두고 넘으면 거절한다. 미리보기는
  데이터 파이프라인이 아니다.
- 프론트의 `isRemoteInlinePreviewFile` 은 백엔드 `inline_media_type` 의 **거울**이다.
  어긋나면 프론트는 그리려 하고 서버는 415 를 주는 조합이 된다.

## WS reconnect auth — ticket first, same-origin cookie fallback (2026-07-24)

**The root cause of "all panes stuck on 다시 연결 중 until a refresh":** WS reconnect needed a `/api/ws-ticket` HTTP fetch to get a ticket, and that fetch reuses the browser's **shared HTTP/2 connection** — the one that wedges on mobile network switches / the Cloudflare single tunnel. When it wedges, no ticket → no reconnect → only a page reload (fresh connection pool) recovers. The pre-pushed ticket (`_push_ws_tickets`, 10s interval / 30s TTL) bypasses this, but only if a valid stash exists — it doesn't on first connect, after >30s disconnect (phone locked), or once burned by a failed attempt.

**Fix (`backend/ws_auth.py`):** the WS handshake authenticates by ticket **or**, if none, by the same-origin auth cookie (`iterm_auth`). A fresh WebSocket is always a fresh TCP connection, so it sidesteps the wedged HTTP/2 pool, and the cookie rides the handshake automatically — reconnect no longer depends on an HTTP fetch. Both `routes/terminal_ws.py` and `routes/host_ws.py` call `authenticate_ws()`.

- **CSWSH defense:** the cookie is `SameSite=Strict` (browser won't attach it cross-site) **plus** an Origin check — cookie fallback is refused unless `Origin` is in `ALLOWED_ORIGINS` (or, when that's unset/wildcard, `Origin` host == `Host`). No `Origin` header (non-browser) → cookie fallback refused. Tickets are unaffected by the Origin check.
- **Same trust as every cookie endpoint:** fallback uses `verify_token`, which rejects scoped / otp_pending tokens. (The app no longer issues scoped tokens; the rejection stays because an old `ITL_TOKEN` may still be sitting in a remote tmux env until it expires.)
- **Client (`Terminal.jsx` `connect()`):** when the ticket fetch fails and it is **not** a 401 (i.e. the wedge case), it no longer bails — it opens the WS with no ticket and lets cookie auth bootstrap it. `buildWsUrl` omits the `ticket` param when falsy. Genuine auth expiry (401) still routes to the login screen; if the cookie is also dead the server closes 1008 and the next ticket fetch's 401 triggers login.

**SSE and raw-file tickets got the same cookie fallback (2026-07-24).** Same wedge, same cure — but simpler, because both are ordinary GET routes (not a WS handshake), so they reuse `verify_auth_token` directly instead of `ws_auth`:
- **SSE** (`/api/tab-state/events`, `useWorkspaceTabs.js`): the client now opens `new EventSource('/api/tab-state/events')` with **no** `/api/sse-ticket` POST — EventSource carries the same-origin cookie automatically. The endpoint takes ticket-or-cookie. This also removes the ticket POST that fed the SSE-reconnect storm.
- **Raw file** (`/api/files/raw`, `FileEditor.jsx`): the `<img>` preview loads `?path=…` directly (cookie) with **no** `/api/files/raw-ticket` POST. The endpoint's non-ticket branch now accepts the cookie (`verify_auth_token(authorization, auth_cookie)`); `validate_path` still scopes the path to the workspace.
- CSRF for these two is the app-wide convention — the cookie's `SameSite=Strict` — not a per-endpoint Origin check (a same-origin `<img>`/EventSource GET often sends no `Origin`, so requiring one would break it). The WS handshake keeps its stricter Origin check because browsers always send `Origin` there.
- ⚠️ **SSE 는 그 뒤 티켓 방식으로 되돌아왔다** (`useWorkspaceTabs.js` 의 NOTE 참고 —
  쿠키 폴백으로 바꾸자마자 SSE 폭주가 재발했다). 백엔드는 여전히 ticket-or-cookie 를
  받지만 프론트는 티켓으로 연결한다. 실측(7일)에서도 `POST /api/sse-ticket` 306회 ≒
  SSE 연결 304회로 1:1 이다. 즉 **이 문단의 "새 클라이언트는 티켓을 안 부른다" 는
  raw-file 에만 해당한다.**
- Ticket endpoints stay for backward-compat with cached clients; the raw-file client
  doesn't call them.

## Tab/session close model (as of 2026-07)

Closing a tab **terminates all its inner sessions** (no detach/keep-alive). `closeTab` always runs `closeAndTerminate`; there is no separate "kill session" menu item. Network-drop reconnection is unrelated resilience and still auto-recovers. See memory `project_close_session_model`.

## Multi-device tab-state sync (the echo rule, 2026-07-30)

Two clients open at once (PC + phone) share one server-side tab-state. The rule that keeps them from fighting:

**A no-op must produce no version.** `save_tab_state` stamps a fresh `updated_at` regardless of content, and that stamp is broadcast over SSE. Applying a received state used to hand `setTabs` a brand-new array, which re-armed the save effect, which PUT the *same* content back — so two devices bounced identical state off each other about once a second, forever. Three locks, all of which must stay:

1. `PUT /api/tab-state` compares the sanitized payload against the stored row and returns `{"status":"unchanged"}` without saving or notifying when they match (`routes/user_state.py`).
2. `applyServerTabState` returns the **previous array reference** when the incoming state is content-equal (`utils/tabStateSync.js` `areTabsEquivalent` — key-order-insensitive, so a server round-trip doesn't read as a change).
3. The save effect skips the PUT entirely when the tabs' fingerprint equals the last known-synced one.

Related behavior, same file:
- **`activeTabId` is never live-synced**, and on restore this device's remembered tab wins if it still exists — the server value is whatever device saved last, so adopting it unconditionally drags you to the PC's tab on every refresh.
- When the tab you're on disappears (another device closed it), you land on the **neighbor at that index**, not `tabs[0]`.
- The active-tab validator does nothing while `tabs` is empty. Boot order is: validator effect runs before restore, so clearing there would erase the remembered tab before the restore can match it.
- `localDirtyRef` (the "a save is pending, don't let SSE overwrite" latch) is released in the effect cleanup. It used to stick `true` when a pending save was cancelled — on mount that happens every time, and a stuck latch silently disables live sync until the next local change.

## 원격 세션 소멸 — 인과는 시간 창이 아니라 소켓에 묶는다 (2026-08-09)

호스트가 재부팅되면 원격 tmux 세션이 통째로 사라진다. 그때 `create=0` 재시도는 전부 같은
`exit 42` 로 끝나므로, 백엔드가 `{"type":"session-gone"}` 을 보내고 프론트가 **새 세션
생성(create=1)** 으로 전환한다. 그 전환이 안 걸려 `[session not found]` 가 **50초 간격으로
무한 반복**되던 버그가 있었다. 두 겹이었고, 둘 다 다시 밟기 쉽다:

- **원격 셸이 죽어도 WS 가 안 닫혔다.** `_stdout_pump` 의 `stdout.read()` EOF 만 믿었는데,
  **PTY 가 붙은 채널에서는 명령이 이미 exit 한 뒤에도 read 가 그대로 앉아 있을 수 있다.**
  결국 소켓이 죽은 걸 알아채는 건 클라이언트 하트비트(15s ping + 35s 임계 = **50s**)뿐이었다.
  지금은 `_watch_exit` 가 `process.wait_closed()` 를 기다렸다 브리지를 끝내고, 소켓은 SSH
  정리를 **기다리지 않고 먼저** 닫는다(`conn.wait_closed()` 에도 5s 상한 — 끊긴 망에서 무한히
  붙잡힌다). `TailscaleHostBridge` 는 `isalive()` 20ms 폴링이라 이 병이 없다.
- **판정을 15초 신선도 창으로 쟀다.** 신호와 close 사이 간격은 우리가 정하는 값이 아니다 —
  위처럼 50초가 걸리면 창이 만료돼 평범한 끊김으로 처리되고 다시 `create=0` 이 된다.
  지금은 신호를 보낸 **소켓**에 묶는다(`sessionGoneSocketRef`). 오래된 신호가 다음 소켓으로
  새지 않으면서 창이 필요 없다.

**일반화해서 기억할 것: 두 이벤트의 인과를 시간 창으로 재지 마라. 같은 객체에 묶어라.**
`Terminal.reconnect.test.jsx` 의 "close 가 한참 뒤에 와도(60s)" 케이스가 이 선을 지킨다.

### 도달 불가 호스트 — "열렸다" 는 연결 성공이 아니다 (2026-08-09)

바로 위와 **같은 뿌리의 두 번째 사례**다. 호스트가 꺼져 있으면 WS 핸드셰이크는 성공하고
그 **뒤에** SSH 가 15초 타임아웃으로 실패한다. 그런데 `onopen` 에서 백오프 라운드
(`outageRoundRef`)를 0 으로 되돌리고 있어서, 매 실패가 "첫 시도" 가 되어 150~300ms 만에
재시도 → 또 15초를 태움 → **15초 주기로 영원히**, 그때마다 같은 빨간 줄이 스크롤백에 쌓였다
(실측 로그가 평평한 15~16초 간격이었다 — 백오프가 전혀 안 걸렸다는 뜻).

- **백오프 리셋은 핸드셰이크가 아니라 "쓸 만한 연결" 이 기준이다.** `outageRoundRef` 리셋을
  `reconnectAttemptsRef` 와 **같은 자리**(`RECONNECT_STABLE_RESET_MS` 안정 타이머)로 옮겼다.
  attempts 에는 원래 flapping 가드가 있었는데 라운드에만 없었다.
- **실패 문구는 백엔드가 터미널에 직접 찍지 않는다.** `{"type":"connect-failed","detail":…}`
  컨트롤로 보내고 프론트가 쓴다. 백엔드는 연결마다 새 브리지라 자기가 이미 찍었는지 모른다 —
  **중복 판단은 상태를 가진 쪽이 해야 한다.** 프론트는 같은 사유면 한 번만 쓰고, 사유가 바뀌면
  (타임아웃 → 인증 거부) 새 정보라 다시 쓴다.
- 그 신호를 받은 소켓의 close 는 짧은 재시도 버스트를 건너뛰고 곧장 `keepReconnectingPill`
  사다리(4→8→16→30s)로 간다. TCP 단에서 15초를 기다려 실패한 호스트가 300ms 뒤에 살아날 리 없다.

**두 사례의 공통 교훈: "성공했다" 의 정의를 너무 이르게 잡지 마라.** 겉으로 열린 것과 실제로
쓸 수 있는 것은 다르다.

### 세 번째 사례 — 우리가 죽인 것을 exit 로 읽었다 (2026-08-10)

"세션 재시작" 은 tmux 를 **일부러** 죽이고 재접속이 `create=1` 로 새로 만들기를 기다리는
흐름이다. 그런데 그 죽음은 화면상 "셸이 exit 했다"(= pane 자동 닫기) 와 구별되지 않아서,
**재시작이 곧 pane 삭제**가 됐다 — 눌러도 아무 일 없어 보이고 새로고침해야 돌아왔다.
(진단은 로그가 했다: kill 뒤 그 세션으로 가는 WS 가 한 번도 없고 탭 상태에서도 사라졌다.)

- `Pane` 이 **kill 보다 먼저** `restartAt` 을 세워 `Terminal` 에 넘긴다. 그 뒤의 "세션 없음" 은
  닫는 대신 `create=1` 로 새로 만들어 붙는다.
- **래치는 시계가 아니라 성공으로 푼다** — 새 셸이 붙으면(`terminalReady`) 즉시 내린다.
  `RESTART_GRACE_MS` 는 영영 안 붙는 경우의 안전망일 뿐이다(위 규칙과 같은 이유).
- `forceReconnect` 에는 **지금 살아있는 소켓**(`wsRef.current`)을 넘겨야 한다. 옛 소켓을
  넘기면 이미 떠 있는 create=0 재시도 때문에 `connect()` 의 "연결 중이면 no-op" 가드에
  걸려 우리 create=1 이 조용히 버려진다.
- 예외를 넓히면 **반대 사고**(셸을 끝내도 pane 이 안 닫힘)가 난다. 테스트가 양쪽을 다 잠근다.

## 하단 상태바 — 순정 그대로, 왼쪽 칸만 바꾼다 (2026-08-31)

`status off` 였다. 켠 이유는 둘: **윈도우 목록**(앱 UI 에 없는 유일한 것)과, 왼쪽 칸에
넣을 **이 pane 의 주소**(`1.2`).

**나머지는 tmux 순정을 건드리지 않는다.** 한때 색·오른쪽 칸·갱신 주기를 전부 덮었다가
"바를 너무 커스텀했다" 로 되돌린 자리다. 덮을 이유가 실제로는 없었다 —

- ⚠️ **`status-right` 의 `pane_title` 을 성능 문제로 뺐다가 되돌렸다.** 에이전트 스피너가
  타이틀을 초당 10~12회 바꾸니 상태바가 그만큼 다시 그려진다는 게 근거였는데, **재 보니
  틀렸다**: attach 한 클라이언트가 받는 바이트가 10초에 1,883 → 4,324B, 즉 **초당 ~244B**
  더다(그나마 셸이 루프 명령을 에코한 몫이 섞인 값). 터미널 출력 자체에 비하면 없는 수준이다.
  **성능을 근거로 기본값을 덮기 전에 재라** — 이 절이 그 예다.
- 순정 `pane_title` 이 오른쪽에 `"a1-ubuntu"` 를 그려 준다(셸이 타이틀에 호스트를 넣으므로).
  기기명을 따로 넣을 이유가 없었다.
- ⚠️ 이북 모드에서는 순정 `status-interval 15` 가 **15초마다 화면 갱신 1회**다. 거슬리면
  그 값만 손보면 된다 — 지금은 순정을 우선했다.

**왼쪽 칸만 바꾸는 이유**: 순정은 `[#{session_name}] ` 인데 이 앱의 세션명은 **UUID** 라
`[9bf9790d-` 로 잘려 아무 정보가 아니다. 같은 자리·같은 모양에 pane 주소(`[1.2]`)를 넣는다.

- **왜 필요한가**: "옆에 2번한테 시켜" 라고 말하려면 주소가 필요한데 **자기 주소를 자기가 볼
  방법이 없었다**(MCP `terminal_whoami` 를 쓰는 에이전트만 알 수 있었다). 이제 "옆에
  2번한테 시켜" 가 된다.
- 주소는 앱 개념(탭.pane)이라 tmux 가 모른다 → 백엔드가 tmux **사용자 옵션** `@pane_addr` 로
  새기고(`pane_addr.py`) `status-left` 가 `#{?@pane_addr,…,…}` 로 읽는다. 번호를 세는 곳은
  `pane_targets.build_targets` **하나**다 — 두 곳이 세면 반드시 어긋난다.
- ⚠️ **번호는 밀린다** — pane 을 닫으면 뒤가 당겨진다. 그래서 `PUT /api/tab-state`(번호가
  바뀔 수 있는 **모든** 순간)마다 다시 새긴다. 바뀐 것만 호출한다(탭 상태 저장은 잦다).
- **원격 tmux pane 도 새긴다**(2026-09-02). 그쪽 tmux 는 그 호스트에 있지만, 붙어 있는 동안
  그 브리지가 바로 그 기계로 가는 인증된 SSH 연결을 쥐고 있다 — 자세한 규칙은 아래 "itl" 절.
  원격 맨 셸 pane 은 대상이 아니라 조건부 포맷의 else 로 떨어져 **순정대로 세션
  이름**이 나온다. 원격 세션명(`mobile-abc`)은 그 자체로 읽을 만하다.
- ⚠️ **`MouseDown1Status` 를 되묶어야 한다.** status off 시절에 unbind 해 뒀는데, 바가
  보이는데 눌러도 아무 일이 없으면 고장으로 읽힌다. `unbind-key` 는 서버 전역이라 코드에서
  빼는 것만으로는 안 돌아온다. 우클릭 메뉴는 계속 unbind(우리 컨텍스트 메뉴와 겹친다).
- ⚠️ **한 번 덮은 값은 `-u` 로 떼야 순정이 된다.** 세션 옵션은 세션에 남고 전역을 이긴다
  (실측: 전역 `status on` + 세션 `status off` → 계속 off). 그래서 `lifespan` 이 살아 있는
  세션마다 `set-option -u` 로 옛 커스텀을 걷어낸다. tmux 세션은 백엔드보다 오래 산다.
- **설정은 세 벌이다**: `tmux_manager.create_session` · `main.py` lifespan · `host_manager`
  부트스트랩. 한쪽만 고치면 pane 마다 다르게 보인다.

## tmux 바인딩은 tmux 기본을 따른다 (2026-08-27)

물어야 할 것은 **"alt-screen 인가" 가 아니라 "이 앱이 마우스를 원하나"** 다.

```
tmux 3.4 기본:  if -F "#{||:#{pane_in_mode},#{mouse_any_flag}}" { send -M } { copy-mode -e }
```

`alternate_on` 으로 가르면 less·man 처럼 **alt-screen 이면서 마우스를 안 쓰는** 앱에
휠을 던지고, 앱이 무시해서 아무 일도 안 일어난다.

**선택(드래그·더블·트리플 클릭)도 tmux 가 한다.** 한때 전부 unbind 했는데, `mouse on`
이면 xterm.js 는 이벤트를 tmux 로 넘기므로 unbind 하면 **아무도 선택을 처리하지 않는다**
— 드래그해도 아무 일이 없었다. 결과는 `set-clipboard on`(OSC 52)이 브라우저 클립보드까지
보낸다(`components/terminal/osc52Clipboard.js` 가 받는다).

- ⚠️ **명시적으로 되묶어야 한다.** `unbind-key` 는 서버 전역이고 그 상태가 남는다 —
  코드에서 unbind 를 그만두는 것만으로는 이미 풀린 서버에서 되살아나지 않고, tmux 에는
  "이 키를 기본으로 되돌려라" 가 없다.
- ⚠️ **명령 전체를 한 인자로** 넘긴다. `;` 를 argv 로 쪼개면 tmux 가 앞부분만 바인딩하고
  나머지를 버린다 — 더블클릭이 pane 만 고르고 복사는 안 하는 식으로 조용히 반쪽이 된다.
- ⚠️ **바인딩은 두 벌이다**: 로컬 `tmux_manager`, 원격 `host_manager` 부트스트랩.
- **copy-mode 안의 휠은 덮지 않는다** — tmux 기본이 이미 같다.
- **PageUp/Down 은 `alternate_on` 그대로.** 그건 마우스가 아니라 **키**다.
- 가운데클릭은 계속 unbind — X11 선택 버퍼는 브라우저에 없다. 임베드라서 다른 것이지 실수가 아니다.
- **우클릭: 그냥 누르면 우리 메뉴, Shift+우클릭은 pane 안의 앱(herdr 등)으로 간다**(2026-10-21).
  - ⚠️ xterm.js 는 Shift+클릭을 마우스 보고 대신 **선택**으로 쓴다 → 프론트가 SGR 우클릭
    보고(`\x1b[<2;c;rM`/`m`)를 직접 PTY 로 보낸다(`attachTerminalInteractions`).
  - tmux 는 `MouseDown3Pane`/`Up3`/`Drag3` 을 `if -F mouse_any_flag { send -M }` 로 묶는다 —
    앱이 마우스를 안 쓰면 버린다(tmux 기본 메뉴는 우리 것과 겹친다). 로컬·원격 두 벌.
  - ⚠️ **Firefox 는 Shift+우클릭에 페이지가 막을 수 없는 자체 메뉴를 띄운다.** 브라우저 규칙이라 못 고친다.
- 🔐 OSC 52 는 **쓰기만** 받는다. 읽기(`?`)는 원격이 사용자 클립보드를 훔쳐볼 통로다.

## 지우면 지워져야 한다 — 브리지가 되살리지 않게 (2026-08-27)

원격 브리지는 세션이 사라진 것을 보면 `create=1` 로 **다시 만든다.** 호스트 재부팅
복구를 위한 장치인데, 사용자가 **직접 지운** 경우엔 정반대로 작동한다 — 우리 쪽에서
죽인 것과 저절로 사라진 것은 겉으로 구별되지 않는다.

→ `session_tombstones`. 죽인 쪽이 표를 남기고, 붙으러 온 소켓은 **붙기 전에** 닫힌다.

⚠️ **`create` 만 끄면 안 된다.** 그러면 붙기는 하고 → 세션이 없으니 `session-gone` 이
나가고 → 클라이언트는 그걸 "새로 만들라" 로 읽어 `create=1` 로 다시 온다. 거절해도 그
고리가 계속 돌고, 무덤이 만료되는 순간 되살아난다. 그래서 `{"type":"session-terminated"}`
를 보내고 닫는다 — 클라이언트는 셸이 exit 했을 때와 같은 길로 가서 pane 을 닫는다
(`Terminal.jsx` `endedByServerRef` 가 그 뒤의 재접속을 끊는다).

⚠️ **무덤은 짧아야 한다(20s).** 붙는 것 자체를 막으므로 길게 두면 같은 이름으로 **새로
여는 것**까지 막힌다 — 호스트 기본 세션명(`mobile`)을 지운 직후라면 그 호스트가 안 열린다.
길 필요도 없다: 클라이언트가 멈추므로 덮어야 할 것은 이미 날아간 재접속 몇 개뿐이다.

⚠️ `force`(kill-server)는 표를 남기지 않는다 — "호스트 통째로 리셋" 은 다음 연결이 새
세션을 여는 게 맞다.

⚠️ **탭 닫기의 kill 은 로컬도 원격도 재시도하고, 끝내 실패하면 말한다**
(`utils/killRemoteSession.js` 의 `killRemoteSession`·`killLocalSession`). 로컬은 오래
`fetch(...).catch(() => {})` 였다 — 배포로 백엔드가 재시작하는 순간 닫은 탭의 세션이 조용히
살아남는다. 원격만 고쳐 두고 로컬은 남아 있던 자리다(2026-10-21).

⚠️ **판정은 pane 단위다 — 탭 단위로 하면 섞인 탭에서 반드시 틀린다.** 점유 판정
(`claimedPrefixesByHost`)이 `tab.type !== 'host'` 면 곧장 빠져나가는 바람에 **로컬 탭
안의 원격 pane 이 통째로 누락**됐다. 쓰고 있는 rpi5 세션이 "이어할 수 있는 세션" 에
떴고, 종료하니 같이 죽었다. pane 은 자기 `hostId` 를 갖는다 — 이 저장소가 같은 자리에서
여러 번 밟았다([[project_tab_color_model]], [[project_tab_unwrap_sanitize]]).

⚠️ **그 목록의 `attached` 는 캐시하면 안 된다.** "이어할 수 있다" 는 *지금*에 대한
단언인데, 60초 캐시가 백엔드 재시작으로 잠깐 떨어졌던 순간의 `0` 을 들고 있었다.
리모트가 붙어 있으면 그 소켓으로 묻고 캐시하지 않는다(왕복이 없으니 캐시할 이유도 없다).

⚠️ **종료는 죽이기 직전에 다시 판정한다**(`host_tmux.assert_not_attached` → 409).
화면은 언제나 과거를 그리므로, 파괴적 동작의 안전 판정을 호출자의 스냅샷에 맡기면 안 된다.
붙어 있는 것을 **일부러** 죽이는 두 곳(세션 재시작 · 탭 닫기)만 `allow_attached` 를 든다.
그리고 재시작은 `recreate` 도 함께 든다 — 무덤을 남기면 **자기 재접속을 자기가 막는다**
(그게 "원격 세션 재시작이 오래 걸린다" 의 정체였다. SSH 는 실측 0.3초로 범인이 아니었다).

⚠️ 관련: **붙어 있는 세션은 "이어할 수 있는" 목록에 넣지 않는다**(`HomeSessions`).
붙어 있다는 건 쓰는 중이라는 뜻이고, 그걸 지우라고 내밀면 위의 되살리기와 정확히
부딪힌다. 열린 탭 판정(`isClaimedSession`)은 **이 브라우저의 탭**만 보므로, 다른 기기나
백엔드가 붙잡고 있는 것은 tmux 의 `attached` 플래그만이 안다.

## Reload vs Restart (pane `…` menu)

Two different things — don't conflate them:

- **Reload terminal** (`onRefreshTerminal`) — bumps `refreshNonce`, remounting xterm. It re-attaches to the **same live tmux session**, so the shell, its PATH/hash, and its processes are untouched.
- **Restart session** (`onRestartSession` → `utils/restartSession.js`) — **kills the tmux session** and reopens a fresh shell at the same cwd. Use when a just-installed binary isn't on PATH yet. Everything running inside dies, so it goes through a confirm dialog.

- **Restart at path** (`onRestartSessionAtPath` → `PaneGrid.handleRestartPaneAtPath`) — the same restart, except a folder picker chooses where the new shell starts. Pick → confirm (the chosen path is in the confirm text) → `restart(cwd)`.

Restart only *kills*; recreation is done by the reconnect (the WS route creates the session when it's missing, using the `cwd` query as the start dir). **So the kill must complete before the remount** — reversed, you re-attach to the still-living session and nothing happens.

⚠️ **The kill must go through `local_mux.kill_session`**, which asks who actually holds the session. When `DELETE /api/sessions/{id}` was hardwired to tmux, a pane whose session was held by something else got a restart that was a **silent no-op**: nothing to kill, so the kill "succeeded" and the reconnect re-attached to the still-alive session. Nothing failed, nothing logged, the button just did nothing. `none` has nothing to kill (the shell dies with the socket).

⚠️ **The picker is owned by App, but what to do with the chosen path is not.** The slot carries an `onPicked`; App honors it and otherwise falls back to filling an empty pane. Adding a third meaning goes in the caller, not in a growing `if` in App.

`cwd` format differs by pane type: **local = workspace-relative** (`validate_path()` strips a leading `/` and joins it onto the workspace, so an absolute path lands somewhere wrong), **remote = absolute** on the remote box.

## Service worker cache version

`frontend/public/sw.js` keeps `CACHE_VERSION = "dev"` as a placeholder. The `stampServiceWorker` plugin in `vite.config.js` overwrites it at build time with a hash of the `assets/` filenames.

Never hand-manage it. If `sw.js`'s bytes don't change on deploy, the browser never detects a service-worker update, `activate` never re-runs, and the old cache lives forever — holding hashed chunks that the next build deletes (`emptyOutDir: true`). The page then self-reloads via `LazyErrorBoundary` when a lazy chunk 404s.

The plugin must run **before** `precompressAssets`, or only the `.br`/`.gz` copies keep the stale bytes.

## 종료·실패에는 상한이 있어야 한다 (2026-08-20)

로그 감사에서 나온 셋. 뿌리가 하나다 — **끝나지 않는 대기를 그대로 뒀다.**

### 재시작 23회 중 13회가 SIGKILL 이었다

`stop-sigterm timed out → SIGKILL` 이 반복되고 있었고, 그때마다 uvicorn 로그가
`Waiting for connections to close` 에서 멈춰 있었다(횟수까지 정확히 일치). 원인은
`shutdown()` 이 각 연결에 거는 `transport.close()` 가 **write buffer 를 먼저 비우는**
graceful close 라는 것 — 멈춘 피어(모바일 전환·포화된 터널)에 물린 터미널 WS 하나가
그 버퍼를 붙잡으면 `connection_lost` 가 영영 안 온다. 실측에서 걸린 태스크는 매번 1개였다.

- `uvicorn.run(timeout_graceful_shutdown=5)`. 실측: 15s+SIGKILL → **6s + 정상 종료**.
- SIGKILL 이면 lifespan 의 `finally` 가 통째로 날아간다(SQLite close, SSH/SFTP 풀).
  `main.py` 의 "강제 종료로 detach hook 이 못 돈 orphan usage row 정리" 는 그 상태를
  시작 때 청소로 덮고 있던 흔적이다.
- ⚠️ **`sftp_pool.close_pool` 의 `await conn.wait_closed()` 에는 상한이 없었다.** 이건
  lifespan **안**이라 uvicorn 의 graceful 상한이 이미 지난 뒤에 돈다 — 여기서 막히면
  아무도 안 구해준다. 상한은 연결마다가 아니라 **전체에 한 번**(죽은 호스트 N 대면 N 배).
- 두 상한은 같이 움직인다: `graceful(5s) + POOL_CLOSE_TIMEOUT_SEC(3s) < TimeoutStopSec(15s)`.
  `tests/test_shutdown_is_bounded.py` 가 이 부등식을 잠근다.
- ⚠️ **배포마다 `ERROR: Exception in ASGI application` 이 한 번 찍힌다 — 정상이다.**
  끝까지 남는 그 "1 running task" 는 SSE 스트림(`/api/tab-state/events`)이고, 응답이
  끝나지 않는 요청이라 상한에 걸려 취소된다. 그 `CancelledError` 가 starlette 의
  streaming 미들웨어를 지나 ASGI 층에 보고되는 것뿐이다(마지막 줄이
  `Task cancelled, timeout graceful shutdown exceeded` 인지 보면 구별된다).
  **예전엔 안 보였던 이유는 그 시점에 프로세스가 이미 SIGKILL 당했기 때문**이지,
  안 일어나던 일이 아니다. 숨기지 않는다 — ASGI 예외를 통째로 삼키면 진짜 오류가 묻힌다.

### 실패를 캐시하지 않으면 죽은 호스트가 화면을 붙잡는다

`_fetch_host_tmux_sessions` 는 성공만 60초 캐시했다. 꺼진 호스트 하나가 조회 때마다
SSH connect timeout(15초)을 새로 태우고, batch 는 `gather` 라 그 15초가 **응답 전체**의
대기였다 — 홈의 "이어할 수 있는 세션" 이 열 때마다 15초씩 멈춰 있었다.
실측: 15.10s → 0.01s → 0.01s, `refresh=true` 는 15s(살아 돌아온 호스트용 탈출구).

**일반화: 느린 실패는 캐시하지 않으면 매번 같은 값을 다시 산다.** 실패 TTL 은 성공보다
짧게(살아 돌아왔을 때의 지연) — 이 둘이 상수 한 쌍이다.

### `_closed` 와 "소켓이 죽었다" 는 다른 사건이다

`ws_bridge` 가 소켓이 닫힌 뒤에도 계속 send 해 `Unexpected ASGI message 'websocket.send',
after sending 'websocket.close'` 를 매일 7건씩 쌓고 있었다(닫히는 순간의 pane 출력이
조용히 유실된다).

`on_readable` 이 `_closed` 를 전혀 안 봤다. send 하나가 실패해 `_closed` 가 서도 reader
루프는 그걸 **0.5초 주기로만** 확인하므로 remove_reader 까지 창이 남고, 실패한 flush task
는 이미 `done()` 이라 "돌고 있으면 안 만든다" 가드가 통과돼 **청크마다 새 task** 가
죽은 소켓에 send 했다(로그의 100ms 간격이 이것).

- 그래서 `_ws_gone` 이 `_closed` 와 **따로** 있다. `_closed` 는 PTY EOF(셸 exit)로도
  서는데 그때 소켓은 멀쩡하므로 **마지막 출력은 끝까지 가야 한다.** 하나로 합치면
  둘 중 하나가 반드시 깨진다 — 테스트가 양쪽을 다 잠근다.
- reader 루프는 `sleep(0.5)` 대신 `wait_for(_closed.wait(), 0.5)` 로 즉시 빠져나온다.
- ⚠️ reader 의 finally 에서 flush task 를 거둘 때 **`except Exception` 으로는 부족하다** —
  `CancelledError` 는 `BaseException` 이라 안 잡히고, 그게 새면 flush task 가 고아로 남아
  소켓이 닫힌 뒤에 send 한다. 이 finally 는 run() 이 cancel 해서 도는 자리다.
- `_ws_gone` 은 펌프를 **다 거둔 뒤에** 세운다. 그 전에 세우면 마지막 drain 이 버려진다.

### SSH 풀의 대기에는 전부 상한이 있다 (2026-08-27)

`ssh_pool.get()` 은 **per-host 잠금을 쥔 채** 연결을 연다. 거기서 멈추면 그 호스트로 가는
**모든 후속 요청이 잠금 뒤에 쌓인다** — 홈 화면이 tmux 세션 목록을 주기적으로 폴링하므로
폴링마다 태스크가 하나씩 영구히 늘었다(실측: 종료 시 `Cancel 97 running task(s)`).

⚠️ **멈춤은 예외가 아니라서 실패 캐시에도 안 걸린다.** `_fetch_host_tmux_sessions` 의
캐시는 예외에만 반응한다 — 상한이 있어야 멈춤이 예외가 되고, 그때 캐시가 받아 다음
폴링을 막는다. 캐시와 상한은 **한 세트**다.

- `SSH_POOL_CONNECT_SEC`(20) · `SSH_POOL_COMMAND_SEC`(20) · close 5s.
- `login_timeout`(20s)도 함께. `connect_timeout` 은 **TCP 까지만** 재고 인증 단계는
  asyncssh 기본이 **120초**다 — TCP 는 받아 주면서 인증에서 멈추는 호스트가 그 2분을 잡는다.
- 타임아웃은 `logger.warning` 으로 남긴다. 이 사고가 오래간 이유가 **조용해서**였다.

### 연결 반납은 `_release_connection` 만이 한다 (2026-08-27)

`db/*.py` 의 쿼리는 `_get_connection()` 으로 빌리고 **반드시 `_release_connection()` 으로
반납**한다. `conn.close()` 를 부르면 연결은 닫히지만 `_pool_size` 가 줄지 않고 큐에도 안
돌아간다 — 풀 크기(10)만큼 부르고 나면 그 다음 호출이 `_pool.get()` 에서 막힌다.

⚠️ 그 호출은 `asyncio.to_thread` 안에서 돌아 **실행기 스레드까지 잡아먹는다.** 그래서
한 함수의 반납 누락이 저장소를 쓰는 **모든 요청의 정지**가 된다. 실측: 반납을 빠뜨린
함수 하나(당시 요청마다 호출되던 호스트 조회)가 앱 전체를 세웠고, 종료 로그에
`Cancel 97 running task(s)` 가 남았다(정상값은 1 — SSE 스트림 하나).

- 풀 대기에는 상한이 있다(`SQLITE_POOL_WAIT_SEC`, 기본 10s). 같은 버그가 다시 나면
  **조용한 정지 대신 시끄러운 실패**가 된다. 상한을 없애면 그 진단 경로가 사라진다.
- `tests/test_sqlite_pool_leak.py` 가 `db/*.py` 를 훑어 직접 `conn.close()` 를 막는다.

## 로그는 "재접속했다" 가 아니라 "왜" 를 남긴다 (2026-08-20)

이 저장소의 버그는 거의 다 재연결에 있는데(memory `project_ws_reconnect_watchdog`,
`project_duplicate_connect_await_window`, `project_ws_ticket_wedge_cookie_fallback`),
로그에는 `WS attach: session=…` 한 줄뿐이라 사후 진단이 늘 추측이었다. **서버는 소켓이
다시 열린 것만 본다 — 무엇을 보고 다시 열었는지는 클라이언트만 안다.**

- 클라이언트가 `reason` / `prev_ms` 를 **핸드셰이크 쿼리에 얹어** 보낸다. 새 엔드포인트도
  새 왕복도 없다(이 저장소가 계속 줄여 온 쪽이라 그게 조건이었다).
- `backend/ws_observe.py` 가 그것을 `WS attach/detach` 두 줄로 옮긴다. `prev=` 가 짧으면
  요동, 길면 단발 끊김 — **원인이 다르므로 로그에서 구별되어야 한다.**
- ⚠️ **명시적 사유가 close 코드를 이긴다**(`reasonLockedRef`). 하트비트·워치독은 소켓을
  **스스로** 닫으므로 onclose 는 말끔한 `close-1000` 을 보고하는데, 그러면 "의심만으로
  멀쩡한 소켓을 죽였다" 는 사실이 묻힌다 — 그게 여기서 가장 재고 싶은 값이다.
- 낱말은 고정 어휘다. 프론트가 서버가 모르는 값을 보내면 전부 `other` 로 접혀 **에러 없이
  조용히 쓸모없어진다.** `tests/test_ws_observe.py` 가 Terminal.jsx 를 읽어 대조한다.
- 🔐 그 값은 클라이언트가 준 것이다. 인증·라우팅에 절대 쓰지 않고, 화이트리스트로 접어
  로그 injection(개행으로 가짜 줄 만들기)을 막는다.

**읽는 법**

| 보이는 것 | 뜻 |
|---|---|
| `reason=heartbeat prev=13s` 가 여러 pane 에 동시에 | 하트비트 오탐 또는 공유 터널 정체 |
| `reason=close-1006 prev=수백초` | 전송단에서 끊겼다 — cloudflared 로그와 시각 대조 |
| `reason=initial` 이 한꺼번에 | 부팅/복원 버스트지 끊김이 아니다 |
| `lived=` 가 60초 근처 반복 | `INACTIVE_PANE_GRACE_MS` 로 우리가 닫은 것(정상) |
| `client error scope=tap-focus … no-keyboard` | 폰에서 터미널을 눌렀는데 키보드가 안 떴다. `refocus=1` 이면 이미 포커스였던 칸, `active=` 는 그 뒤 포커스 자리. `via=proxy` 로도 안 떴던 것이 키보드가 닫힐 때 포커스를 놓게 된 이유다(`releaseFocusWhenKeyboardCloses`). 고친 뒤에도 `refocus=1` 이 보이면 그 해제가 안 걸린 것이다 |

### 그 줄이 보이려면 소음을 솎아야 한다

실측(7일): 앱 로그 34,478 줄 중 **17,663 줄이 access 로그 `200 OK`** 였고 `GET
/api/git/status` 하나가 4,851 줄이었다. `access_log_filter.py` 가 폴링의 **성공만**
솎는다. 규칙 둘, 둘 다 안전 방향이다:

- **2xx/3xx 가 아니면 무조건 남긴다** — 폴링 엔드포인트의 404·500 이야말로 가장 보고 싶은 줄.
- **경로 화이트리스트로만 솎는다.** 새 엔드포인트가 조용해지는 건 사고다.
- WS 핸드셰이크 줄은 절대 안 솎는다(attach/detach 와 짝을 이룬다). `ACCESS_LOG_QUIET=0` 로 끈다.
- ⚠️ **솎되 침묵하지 않는다** — 60초마다 "폴링 성공 N건 생략" 한 줄을 남긴다. 처음 판에는
  이게 없었고, 그 탓에 **업로드 실패를 진단할 때 "그 3분간 이 브라우저의 HTTP 가 살아
  있었나" 를 물을 수 없었다**(공유 HTTP/2 풀 wedge 는 이 배포의 단골 고장인데도).
  요약이 **끊기는 것** 자체가 "클라이언트의 HTTP 가 멈췄다" 는 증거다. 요약은 반드시
  **다른 로거**로 내보낸다 — `uvicorn.access` 로 쓰면 자기 필터를 다시 지나 재귀한다.

**일반화: 로그를 줄일 때는 "없어진 줄로 무엇을 못 묻게 되는가" 를 먼저 물어라.** 소음을
지우는 것과 신호를 지우는 것은 같은 동작이다.

⚠️ **낡은 클라이언트는 `reason=unset` 으로 찍힌다.** 브라우저가 새 번들을 받아야 사유가
붙는다 — 배포 직후 `unset` 이 섞이는 것은 정상이다.

## tailnet 주소가 안 될 때는 tailnet 에게 묻는다 (2026-10-10)

라즈베리파이의 Tailscale **노드 키가 만료**돼 tailnet 에서 빠졌는데, 앱이 사용자에게 준
말은 `연결 실패: 100.90.58.69:22 응답 없음 (15초 시간 초과)` 한 줄이었다. 그 문구로는
공유기·비밀번호·방화벽·앱 중 무엇을 봐야 하는지 알 수 없다 — **우리는 그 주소가 tailnet
주소인 걸 알면서 tailnet 상태를 묻지 않았다.** 로컬 tailscaled 에게 물으면 원격 왕복 0 이다.

`backend/tailnet.py` 가 `open_connection` 의 연결 실패 문구 뒤에 사유를 한 문장 붙인다
(노드 키 만료 · 오프라인+마지막 접속 · tailnet 에 없는 기기 · 이 서버의 tailscaled 정지).
그 문구는 터미널의 `connect-failed` 와 SFTP 경고가 **같이 쓰는 하나의 funnel** 이라 한 곳만
고치면 양쪽에 붙는다.

- ⚠️ **판정은 주소로 한다.** `auth_method == "tailscale"` 로 가르면 **평범한 SSH 로 등록된
  tailnet 호스트를 놓친다** — 사고가 난 그 호스트가 정확히 그랬다(`auth_method=password`
  + `100.x` 주소). 범위는 `100.64.0.0/10` · `fd7a:115c:a1e0::/48` · `*.ts.net`.
- ⚠️ **모르면 `None` 이다.** 피어가 멀쩡한데 뭔가 덧붙이면 진짜 SSH 실패를 덮는다. tailscale
  이 없는 기계·파싱 실패·상한 초과도 전부 `None` 이고, 그때 사용자는 원래 문구만 본다.
- ⚠️ **진단은 절대 던지지 않는다.** 에러 경로 안에서 도는 코드라, 여기서 예외가 나면
  설명하려던 에러가 사라진다.
- ⚠️ **인증 실패에는 붙이지 않는다.** 인증까지 갔으면 닿은 것이다 — tailnet 은 범인이 아니다.
- 호스트 하나가 죽으면 그 호스트의 pane 전부가 거의 동시에 실패한다 → **짧은 TTL(10s) +
  단일 비행**으로 `tailscale status` 서브프로세스 폭주를 막는다. 상한(3s)에 걸리면
  **프로세스를 죽인다**(`wait_for` 는 `communicate` 만 취소한다).

## 실패는 두 자리에 쓴다 — pane 과 탭 (2026-10-10)

연결 실패 사유는 서버가 `connect-failed` 로 보내 준다. 문제는 **어디에 쓰느냐**였다.
한때 스크롤백의 빨간 줄 한 줄이 전부였고, 화면에 남는 것은 하단의 "다시 연결 중…"
스피너뿐이라 **확정된 실패가 무한 로딩으로 읽혔다.**

| 자리 | 무엇 | 파일 |
|---|---|---|
| pane | `HostUnreachableCard` — 원인 측·사유·자동 재시도 간격·[지금 다시 시도] | `terminal/TerminalStatusCards.jsx` |
| 탭 | 빨간 `!` 마크 + **색 빠진 호스트 타일**, title 에 사유 | `tabBar/TabBarTab.jsx` |
| 홈 | "연결할 수 없는 호스트" 줄 | `HomeSessions.jsx` |

- ⚠️ **카드는 `hasContent` 를 보지 않는다.** 쓰다가 호스트가 죽은 pane 이 이 카드가 가장
  필요한 쪽인데, 기존 `ConnectionTroubleCard` 의 `!hasContent` 조건 때문에 **정확히 그
  경우에만 안 떴다.** 그게 "무한 로딩" 의 정체였다.
- ⚠️ **카드는 바이트가 와야 내린다**(`onContent`). 핸드셰이크로 내리면 안 된다 — WS 가
  열리고 그 뒤 SSH 가 15초 뒤 실패하는 것이 이 저장소의 원형 버그다.
- ⚠️ **카드가 뜨면 재연결 pill 은 숨긴다.** 같은 말을 두 번 하는데 그중 하나가 스피너라,
  확정된 실패가 다시 로딩으로 읽힌다.
- ⚠️ **1초 카운트다운을 두지 마라.** pane 마다 초당 리렌더이고 이북 모드에서는 그게 초당
  화면 갱신 하나다. 알아야 하는 것은 남은 초가 아니라 "자동으로 다시 시도한다" 다.
- ⚠️ **실패를 아는 순간 로딩 시늉을 멈춘다.** 화면이 두 말을 하면 사람은 **움직이는 쪽을
  믿는다** — "연결할 수 없습니다" 카드 뒤로 스켈레톤이 계속 펄스하면 그건 여전히 무한
  로딩이다. 멈춰야 하는 자리가 **둘**이다(한쪽만 고치면 나머지가 계속 거짓말한다):
  - 터미널 스켈레톤 — `statusCardShown` 이면 안 그린다(`Terminal.jsx`). 카드 배경이
    반투명이라 뒤에서 도는 애니메이션이 그대로 비친다.
  - 헤더 레일 스켈레톤 — `loading={… && !terminalReady}` 가 영영 안 붙는 pane 에서
    **영원히 펄스**한다(`Pane.jsx`). 실패 스토어를 같이 본다.
- ⚠️ **확정적인 실패는 15초를 기다리지 않는다**(`tailnet.precheck`). 노드 키 만료·tailnet 에
  없는 기기는 핸드셰이크 자체가 불가능한데, 그걸 알면서 TCP 타임아웃을 태우는 것은 "곧 될
  것처럼" 로딩을 15초 보여준 뒤 실패를 말하는 것이다.
  - ⚠️ **단순 `offline` 로는 끊지 마라.** Tailscale 의 Online 은 컨트롤 플레인 기준이라
    직접 경로가 살아 있는데도 offline 으로 보일 수 있다 — 그걸로 끊으면 **닿는 호스트를
    못 쓰게 만든다.** 확정적인 것만 끊고 나머지는 평소대로 붙어 본다.
- **탭 표시가 따로 있는 이유**: 카드는 그 pane 을 **보고 있을 때만** 보인다. 다른 탭에서
  일하는 동안 호스트가 죽으면 그 탭을 열기 전까지 아무 표시가 없었다. 통로는
  `utils/paneFailure.js`(모듈 스토어 + 탭 단위 접기), `agentStatusStore` 와 같은 이유로
  컨텍스트가 아니다.
  - ⚠️ **pane 이 사라지면 반드시 지운다**(언마운트 cleanup). 안 지우면 닫힌 세션의 경고가
    영원히 남는다.
  - ⚠️ **같은 사유의 재보고는 삼킨다.** 실패는 재시도 사다리(4→8→16→30s)마다 다시 올라오는데,
    그때마다 새 참조를 내면 탭 바가 그 주기로 리렌더된다.
  - ⚠️ **타일을 CSS `filter`/`opacity` 로 죽이지 마라.** 마크가 타일의 **자식**이라 경고 `!`
    까지 같이 회색이 되어 사라진다(그렇게 만들었다가 화면에서 보고 되돌렸다). 색 자체를
    중립(`color.muted`)으로 바꾼다.
  - 실패와 permission 이 같은 `!` 글리프인 것은 의도다. 9px 마크 안에서 글리프를 둘로
    나눠봐야 안 읽힌다 — 구별은 **타일 색**이 한다(실패만 색이 빠진다).

## `.env` 로드는 앱 import 보다 먼저다 (2026-08-31)

이 저장소의 여러 모듈이 **import 시점에** `os.getenv` 를 읽는다 — `sqlite_storage` 의
`DB_PATH`, `_deps` 의 `WORKSPACE_ROOT`, `tmux_manager` 의 `TMUX_SOCKET_NAME`,
`ssh_pool` 의 타임아웃들. `load_dotenv` 가 그 아래에 있으면 그 값들에는 `.env` 가
**영영 닿지 않는다.** 에러는 안 난다 — 조용히 기본값으로 뜬다.

⚠️ **프로덕션은 systemd 의 `EnvironmentFile=.env` 가 가려 준다.** 드러나는 곳은
`python run.py`(dev) 다: 거기서 `TMUX_SOCKET_NAME` 이 기본값 `iterminallist-app`,
곧 **운영 소켓**으로 떨어진다. 개발용으로 띄운 인스턴스가 운영 tmux 서버와 DB 를
잡는다는 뜻이다 — 격리 인스턴스를 띄우다 실제로 그렇게 붙었다.

`tests/test_dotenv_before_imports.py` 가 순서를 잠근다. 그 테스트는 "import 시점에
env 를 읽는 모듈" 목록의 **전제까지** 검사한다 — 목록이 낡으면 지키는 것 없이 통과만
하기 때문이다.

## Backend module layout

`main.py` owns only the app object, middleware, lifespan, and router registration. Endpoints live in `routes/*.py`; shared state lives in focused top-level modules. **Add new endpoints to a `routes/` module, never back into `main.py`.**

| Module | Owns |
|---|---|
| `routes/auth.py` | login/token, OTP, passkey |
| `routes/sessions.py` · `routes/terminal_ws.py` | session REST · local terminal WS |
| `routes/tools.py` · `host_tools.py` · `db/tools.py` | 설치 도구 목록 · 설치 여부 프로브 |
| `routes/hosts.py` · `routes/host_ws.py` · `routes/host_files.py` · `routes/host_git.py` | SSH hosts |
| `routes/files_read.py` · `routes/files_write.py` | workspace files, split by side effects |
| `routes/user_state.py` | UI settings, command history, tab state, SSE |
| `_deps.py` | boundary validators (`validate_path`, `is_safe_id`), auth dependency |
| `tickets.py` | WS/file/SSE single-use tickets (together so their rules stay in lockstep) |
| `session_launch.py` | cwd/shell resolution + ownership check — REST and WS **must** share this |
| `ws_clients.py` · `sse_broadcast.py` · `file_index.py` · `system_monitor.py` · `auth_cookie.py` · `models.py` | shared state / helpers |

`sqlite_storage.py` composes per-domain mixins from `db/` (`db/schema.py` owns all DDL). Call sites are unchanged — it is still `storage.list_hosts(...)`. **A mixin left out of the composition still imports cleanly and passes lint**; it only fails at the call site, in production. `tests/test_storage_mixins.py` does one round-trip per domain to catch that.

**Router registration order is matching priority.** FastAPI takes the first route that matches, so reordering `main.py`'s registration list can silently route a literal path into a `{param}` handler. Tests do not catch this. When refactoring, diff the route list *including order* against the previous commit:

```python
[(sorted(r.methods), r.path) for r in main.app.routes]   # compare as a list, never sorted
```

Tests that reach into module internals (`patch.object(main, "storage")`, `main._zip_directory_bytes`) must follow the code when it moves — a stale patch target does not fail loudly, it silently patches nothing and hits the real dependency.

## Agent status detection (2026-07-21)

Terminal panes report agent state (`working` / `permission` / `idle`) with **no LLM call** — it is parsed from the tmux pane title.

**tmux already parses OSC 0/2 titles for us.** That is the whole trick: no PTY byte scanning, no chunk-boundary carry, no backpressure interaction. Two feeds:

| Feed | Covers | Latency |
|---|---|---|
| xterm `onTitleChange` (`createXtermInstance.js`) | any attached pane, **incl. remote SSH hosts** | instant |
| backend `tmux list-panes -a -F` poll (`agent_status_watcher.py`) | local sessions **with no client attached** | 1.5s active / 5s idle |

Remote panes live in the *remote* box's tmux, so the backend poll cannot see them — remote status depends **entirely** on the xterm feed, which means a remote pane no browser is attached to has **no status at all**. That is a fact, not a bug: we have no way to look. Never fold that blank into "idle".

Both feeds require `set-titles on` + `set-titles-string '#{pane_title}'`; tmux's default is **off**, which forwards nothing. Set in three places: `tmux_manager.create_session` (new local), `host_manager` remote bootstrap, and globally in `lifespan` (so sessions that outlived a backend restart still report).

Parser lives twice — `backend/agent_status.py` and `frontend/src/utils/agentTitle.js`. **They must agree**, so the case table is single-sourced at `shared/agent-title-cases.json` and both test suites read it. Add cases there, not in either test file.

Traps:
- Braille spinners change the title 10–12×/sec. Every layer folds spinner-only changes (`is_spinner_only_change`) — skip it and the SSE broadcast or React re-render storms.
- Agent names are matched as **whole tokens**. Substring matching made `android` ⊃ `droid`, `opencode-blinker` ⊃ `opencode`, `~/codex/ready` ⊃ `codex` all false-positive.
- Status rides the **existing** tab-state SSE as `{type:'agentStatus'}`. Never open a second EventSource — see `project_sse_reconnect_storm`.
- `idle` deliberately draws no tab badge; a dot on every agent tab is noise, not signal.

Detection rules ported from [stablyai/orca](https://github.com/stablyai/orca) (MIT), `src/shared/agent-title-status.ts`.

## 퀵바 기본값 — 멀티플렉서 키는 안 싣는다 (2026-09-03)

한때 tmux 프리픽스 키 여섯 개(`T·c` `T·%` `T·"` `T·z` `T·o` `T·n`)를 기본으로 심었다.
근거는 "이 앱의 팬은 대개 tmux 안" 이었는데, 실제로는 **폰의 짧은 바에서 정작 자주 쓰는
것을 스크롤 뒤로 밀어냈다.** 거기 있어야 하는 것은 엔터·지우기·화살표·^C 다. 새 윈도우를
여는 일은 앱의 탭 UI 가 이미 한다. 필요하면 설정 프리셋에서 골라 넣는다(`TMUX_KEYS` 는
그 프리셋용으로 남아 있다).

기본 바는 이것뿐이다: **빠른입력 · 화살표 · ESC TAB ⏎ ⌫ · ^C · CTRL · 복사/붙여넣기.**

- ⚠️ **엔터(`⏎`)와 지우기(`⌫`)가 오래 빠져 있었다.** 소프트 키보드로 칠 때는 안 아쉬운데,
  퀵바만으로 다루면 **줄을 끝낼 수도 고칠 수도 없다.** 둘 다 기본에 넣었다.
- ⚠️ **조합키는 `^C` 와 `CTRL` 둘만.** 나머지(^A ^E ^U ^W ^R ^L ^D ^Z, ALT, PgUp/PgDn)는
  프리셋으로 내렸다. 그 둘을 남기는 이유는 **각각이 유일한 길**이라서다: `^C` 는 소프트
  키보드를 안 열고 중단하는 유일한 길(바에 알파벳 키가 없어 CTRL 토글로는 못 만든다),
  `CTRL` 은 나머지 조합을 만드는 유일한 길이다.
- **여기에 키를 더하기 전에 "이게 없으면 폰에서 무엇을 못 하나" 를 먼저 답할 것.**
  스크롤 뒤로 밀린 키는 없는 키다.
- 길게 누르면 연타된다(`utils/keyRepeat`, 420ms 뒤 80ms). ⚠️ 반복은 `kind: 'send'` 에만
  붙는다 — kind 를 바꾸면 조용히 안 된다.
- ⚠️ **기본값만 바꾸면 이미 저장된 사용자에게는 영영 반영되지 않는다**(`mobileKeys` 는 첫
  실행에 저장된다). `migrateMobileKeys` 가 저장된 바를 **한 번** 훑어 옛 `mux_` 키를 걷고
  없는 키를 넣는다. **한 번만이다**(`MOBILE_KEYS_REVISION`) — 매번 돌면 사용자가 지운
  키가 계속 되살아나 지울 방법이 없어진다.

## 퀵바의 프리픽스 키 (2026-09-02, 위 절로 대체됨)

tmux 프리픽스 키 프리셋(`utils/mobileKeys.js` 의 `TMUX_KEYS`): `T·c`(새 윈도우)·`T·%`·
`T·"`(분할)·`T·z`(줌)·`T·o`·`T·n`. 기본 바에는 안 실리고 프리셋에서 골라 넣는다.

⚠️ **프리픽스는 하나다(`\x02`).** 한때 `\x02\x02` 였고 근거는 "이 앱의 pane 은 언제나
바깥 tmux 클라이언트 안" 이었다 — 바깥 tmux 가 `^B` 를 먹으니 `send-prefix` 를 태워야 했다.
지금은 팬이 붙는 tmux 가 유일한 tmux 다. 이중으로 보내면 안쪽이 두 번째를 명령 키로 읽어
아무 일도 안 일어난다.

- **tmux 가 아닌 멀티플렉서의 키는 싣지 않는다.** 같은 `C-b` 라도 뒤 글자가 달라, 섞어 두면
  **눌러도 아무 일이 없는 키가 바에 남는데 그 실패는 조용하다.** 필요하면 커스텀 키로
  넣는다(퀵바는 원래 임의 바이트열을 보낼 수 있다: `kind: 'send'` + `payload`).
- **사용자가 바를 손댔으면 그것이 이긴다.** 우리가 심은 것은 `mux_` id 로 알아보고,
  사용자가 프리셋에서 손수 넣은 키는 건드리지 않는다(`syncMuxKeys`).
- **한 번 심었으면 다시 안 심는다**(`seededFor`). 매번 심으면 사용자가 지운 키가 계속
  되살아나 지울 방법이 없어진다.
- `utils/mobileKeys.test.js` 가 ① 프리픽스가 하나인지 ② 다른 멀티플렉서 프리셋이 없는지
  ③ 구분자가 키와 함께 걷히는지를 잠근다.

## 상단 주소는 `cd` 를 따라간다 — 새 폴링 없이 (2026-09-02)

에이전트 상태 폴링이 **이미** `#{pane_current_path}` 를 읽고 있다(`PANE_FORMAT`, 같은 tmux
호출의 칸 하나라 공짜) 그리고 이미 SSE 로 흘려보낸다. 그런데 `_diff` 가 **cwd 를 비교에서
빼놓아서**, 타이틀이 안 변하는 셸에서 `cd` 를 하면 아무 신호도 안 나갔다 — 그게 상단 주소가
"반쯤 수동" 이던 정체다. 비교에 cwd 를 넣는 것으로 끝난다(`cd` 는 사람 속도라 스피너와 달리
폭주 위험이 없다).

- 프론트는 그 값을 **신호로만** 쓴다(`useActiveTerminalCwd`). 화면은 워크스페이스 **상대**
  경로도 필요한데 그 환산은 서버만 할 수 있어서다 — 상대 경로 계산을 프론트에 베끼면 두 곳이
  반드시 어긋난다. 그래서 `cd` 한 번당 배치된 요청 하나.
- **원격 tmux 도 따라간다.** 원격 우편함을 걷으러 이미 호스트당 5초에 한 번 나가는
  왕복(`remote_outbox`) 에 활성 tmux pane cwd 를 같이 싣는다. 추가 SSH 연결·요청·폴링은
  없고, 백엔드 캐시가 경로 변경분만 기존 SSE 로 보낸다. 원격 경로는 이미 절대경로라
  프론트에서 바로 쓰고 확인용 `/cwd` 요청을 다시 보내지 않는다. tmux 가 아닌 `none`
  pane 은 원격 tmux 경로를 알 수 없으므로 기존 표시를 유지한다.
- ⚠️ 스토어의 SSE 적용에도 **cwd 를 비교에 넣어야 한다**(`agentStatusStore`). 거기서
  타이틀·상태만 보고 early-return 하면 백엔드를 고쳐도 화면은 그대로다.
- 픽커에서 **없는 폴더를 만들어 들어갈 수 있다**(`NewFolderRow`, 로컬·원격 공통). 이미 있던
  `POST /api/files/create` 와 `POST /api/hosts/{id}/files/create` 를 쓴다.

## 경로를 고를 때 "무엇으로 열까" 도 고른다 (2026-09-02)

폴더 픽커 아래에 칸 두 개(`components/common/TerminalLaunchOptions.jsx`) — **터미널**
(tmux/none)과 **셸**(bash/zsh/sh). 안 고르면 설정을 따른다.

**설정과 이 값은 다른 것이다.** 설정은 "앞으로 여는 것 전부", 이 값은 "이 pane 하나".
그래서 `utils/multiplexer.js` 의 "고르는 자리는 설정 한 곳뿐" 을 어기지 않는다 — 그 규칙이
막는 것은 **같은 기본값이 두 군데 저장되어 어긋나는 것**이고(호스트마다 또 고르게 했다가
되돌린 그 일), 이건 저장된 기본값이 아니라 그 자리에서 한 번 내린 결정이다.

- ⚠️ **빈 값이 "기본" 이다**(`utils/launchOptions.js` `cleanLaunch`). 안 고르면 pane 에 키를
  아예 안 만든다. 기본값을 문자열로 박으면 나중에 설정을 바꿔도 옛 pane 이 안 따라온다.
- ⚠️ **이 값은 "만들 때" 만 쓰인다.** 로컬은 `holder_of()` 가, 원격은 `_build_remote_command`
  의 탐색이 먼저다 — 살아 있는 세션에는 **붙잡고 있는 쪽**이 이긴다. 그래서 재연결 때 이
  값이 실려도 아무것도 바꾸지 않는다.
- ⚠️ **픽커는 열 때마다 선택을 잊는다.** 이 컴포넌트들은 닫혀도 언마운트되지 않아
  (`return null` 이라 상태가 그대로 산다) 지난번에 고른 값이 다음 열기에 남아 있었다 —
  한 번 none 을 고르면 그 뒤로 계속 none 으로 열렸다. **한 번짜리 선택은 한 번만 산다.**
- **셸 칸은 로컬·원격 둘 다 그린다.** 원격도 tmux `new-session` 과 맨 셸에 고른 것을 먹인다
  (`_shell_expr`). ⚠️ 없으면 **로그인 셸로 떨어진다** — 고른 셸이 그 호스트에 없다고 pane 이
  죽으면 고친 게 아니라 부순 것이다.
  - ⚠️ **원격에는 로컬 `기본 셸` 설정을 보내지 않는다.** 그건 이 서버의 개념이라, 보내면 남의
    호스트 로그인 셸(대개 zsh)을 매번 덮는다. `buildWsUrl` 의 `shell` 에 **기본값을 두지
    않는** 이유가 이것이다 — 'bash' 로 채우면 "안 고름" 과 "bash 를 고름" 이 구별되지 않는다.
  - 🔐 이 값은 원격 셸 명령 문자열에 그대로 들어간다 → `routes/host_ws.REMOTE_SHELLS` 화이트
    리스트 밖은 버린다.
- ⚠️ **터미널을 여는 자리에서만 켠다**(`launchOptions` prop). 로컬 편집기의 "시작 경로"
  픽커는 경로를 설정에 적을 뿐이라 켜지 않는다.
- 원격은 **사용자가 방금 고른 값이 호스트 행보다 위다.** 브리지가 `from_host_row(host,
  fallback=…)` 을 지나므로 fallback 만으로는 행에 값이 있을 때 조용히 무시된다 → 라우트가
  행을 **복사해서** 덮는다(저장하지 않는다).
- "경로 지정해 재시작" 도 같은 칸을 쓴다. ⚠️ **죽이기 전에** pane 에 새긴다(`setPaneLaunch`)
  — 순서가 뒤집히면 이번 재시작이 옛 선택으로 뜬다. 다시 "기본" 을 고르면 두 키를 걷어낸다.

## tmux 기반 터미널 — herdr 는 걷어냈다 (2026-09-05)

이 앱의 컨셉은 **tmux 위의 편리한 터미널**이다. 로컬 pane 도 원격 pane 도 tmux 세션에
attach 하고, 연결이 끊겨도 백엔드가 재시작돼도 셸은 tmux 가 붙잡고 있다. 2026-09-01 에
herdr 를 두 번째 멀티플렉서로 나란히 실었다가 **09-05 에 통째로 걷어냈다** — "살아있는
세션 목록" 을 두 곳에 묻고, 설정과 현실이 어긋나는 자리가 두 배가 되고, 상태바·pane
주소·에이전트 상태 폴링·세션 무덤처럼 tmux 위에 얹은 것들이 전부 "herdr 에선 안 된다"
가 됐기 때문이다. 하나만 깊게 받치는 쪽이 맞다.

남은 선택은 하나다 — 설정 → 세션 멀티플렉서(`defaultMultiplexer`)의 **`tmux` / `none`**.
`none` 은 붙잡지 않는 맨 셸이고(닫으면 끝), tmux 가 없는 호스트나 일회성 셸에 쓴다.
옛 `use_remote_tmux=0` 이 이것으로 되짚힌다.

- 어휘는 `backend/multiplexer.py` 와 그 거울 `frontend/src/utils/multiplexer.js`.
  실행 갈래는 로컬이 `backend/local_mux.py`, 원격이 `host_manager._build_remote_command`.
- ⚠️ **저장돼 있던 `herdr` 값은 `normalize` 가 기본값(tmux)으로 접는다** — 설정·호스트
  행·pane 의 launch 키 어디에 남아 있든. 죽은 것으로 읽히는 것보다 tmux 로 여는 쪽이
  안전하다. 이 규칙이 없으면 그 사용자의 탭이 sanitize 에서 통째로 지워진다.
- ⚠️ **걷어낼 때 이미 떠 있는 세션은 아무도 치우지 않았다.** herdr 시절 원격 kill 경로는
  tmux 에게만 물어서 herdr pane 을 닫아도 세션이 남았고, 제거 커밋도 그것을 정리하지 않았다.
  그래서 ubuntu-lab 에 `mobile-*` herdr 서버 5개가 7주 동안 살아 있었다(둘은 안에서 에이전트가
  돌고 있었다, 2026-10-21 수동 정리). **멀티플렉서를 더하거나 뺄 때는 "이미 만든 세션은 누가
  죽이나" 를 같이 답할 것.**
- **고르는 자리는 설정 한 곳뿐이다.** 이 서버의 pane 도 호스트의 pane 도 같은 값을 따른다.
  ⚠️ 호스트마다 또 고르게 두지 마라 — 같은 결정이 두 자리에 생기고, 전역을 바꿔도 옛
  호스트가 안 따라온다(한 번 그렇게 만들었다가 되돌렸다).
- **설정이 정하는 것은 "새 세션을 무엇으로 열까" 뿐이다.** 이미 살아 있는 tmux 세션에는
  설정이 `none` 이어도 tmux 로 붙는다(`local_mux.holder_of`, 원격은 `has-session` 이 먼저).
- ⚠️ **시작 경로는 고른 것과 무관하게 지켜져야 한다.** tmux 는 세션을 만들 때 `-c` 로
  받으므로 cwd 해소를 **tmux 분기 안에** 두기 쉬운데, `none` 은 `ws_bridge` 가 프로세스를
  직접 띄우므로 거기서 안 넘기면 bridge 기본값인 **`$HOME` 에서 뜬다.** 실제로 그랬다 —
  폴더를 골라도 매번 같은 자리에 붙었고, 에러도 로그도 없었다. `tests/test_terminal_ws_cwd.py`.
- **대신 반드시 말한다.** tmux 가 그 기계에 없으면 `{"type":"mux-missing"}` 이 나가고
  pane 이 "닫으면 사라집니다 + [설치]" 를 띄운다(로컬·원격 양쪽에서 보낸다). 판정은
  `persists()` **하나**다.

⚠️ **가장 위험한 자리는 "살아있는 세션 목록" 이다.** 탭 상태 sanitize(`_sanitize_tab_state`)와
세션 행 prune 이 그 목록에 **없는 것을 지운다**(`local_mux.live_session_names`). 그래서:
- **빈 집합은 "전부 죽었다" 가 아니라 "판정 불가" 다.** tmux 서버가 멈춘 모습과 같다.
  지우는 코드는 빈 집합을 보면 손을 뗀다.
- `choice_for` 는 설정을 **못 읽었을 때 `none` 이 아니라 기본값**으로 떨어진다. `none` 으로
  떨어지면 멀쩡한 tmux 세션이 전부 죽은 것으로 읽힌다.

⚠️ **"영속이냐"(`persists`)와 "tmux 냐" 는 다른 질문이다.** `get_tmux_cwd` · tmux 세션
목록/kill 은 **tmux 에게 묻는** 코드라 `none` 호스트에서는 뜻이 없다 → 그 자리는
`from_host_row(host) == TMUX` 로 갈라야 한다.

⚠️ **로컬 세션을 죽이는 코드는 `local_mux.kill_session` 을 지난다.** 붙잡고 있는 쪽에게
보내고, 아무도 안 붙잡고 있으면 아무것도 안 한다 — `tmux_manager.kill_session` 을 직접
부르면 `none` pane 의 "세션 재시작" 이 남의 tmux 세션을 건드린다.

기타 함정:
- ⚠️ **`~/.local/bin` 을 PATH 에 얹어야 한다**(원격은 `REMOTE_PATH_PREFIX`). 비대화형 SSH
  셸의 PATH 에는 없는데 홈에 깐 tmux 나 itl 은 거기 앉는다 — 빼면 방금 깐 것을 "없음"
  으로 읽고 조용히 셸로 떨어진다.
- ⚠️ **TERM 은 실제로 무엇이 도는지에 따른다.** tmux 가 아닌데 `tmux-256color` 를 주면
  terminfo 가 없는 기계에서 앱이 화면을 못 그린다(`TmuxClientBridge(term=...)`).
- ⚠️ 옛 `use_remote_tmux` 되짚기는 프론트·백엔드가 **같은 규칙**이고, **끄기만** 표현한다
  (`=1` 은 "tmux" 라기보다 "설정을 따르라" 다).

## itl — 팬 사이 전달, 설치 없이 (2026-09-02)

### 입력이 입력창에 남던 것 (2026-10-21)

세 가지가 겹쳐 "보냈는데 입력창에 떠 있기만 한다" 가 매번 났다. 하나만 되돌려도 다시 난다.

- ⚠️ **엔터는 붙여넣기와 같은 tmux 명령에 태우지 않는다.** TUI(Claude Code·Codex)는
  붙여넣기를 비동기로 소화해서, 그 전에 도착한 엔터는 붙여넣기에 먹힌다.
  `PASTE_SETTLE_SEC` 뒤에 엔터, `ENTER_RETRY_SEC` 뒤에 한 번 더 누른다. 빈 입력의 엔터는
  에이전트도 셸도 무시하니 두 번째는 무해하다. 끼어들기는 pane 별 `flock` 이 막는다.
- ⚠️ **안쪽 멀티플렉서(herdr·cmux·zellij·tmux·screen)도 엔터를 받는다**(`accepts_enter`).
  tmux pane 안에서 herdr 를 켜면 전면 프로세스가 herdr 라 에이전트 판정에서 빠지고,
  백엔드 경유 배달이 엔터를 생략했다. 글은 그 안의 포커스된 칸으로 간다.
- **같은 기계 안의 배달은 백엔드를 안 지난다** → 꼬리표가 없었고 로그도 없다. CLI 가
  에이전트·멀티플렉서 대상에 직접 꼬리표를 붙인다(셸에는 안 붙인다, `ls` 가 깨진다).
  모양은 `sender_tag` **한 벌**(CLI·`itl_router` 양쪽, 테스트가 같음을 잠근다):
  `[from 2.5 · 답장: itl send 2.5 '…']` — 받는 에이전트가 itl 을 몰라도 답할 곳을 안다.

### 입력과 엔터 전달 확인 (2026-09-30)

`itl send`는 이름이 겹치지 않는 tmux 버퍼로 본문을 붙여넣고(`paste-buffer -p`), 같은
tmux 명령 큐에서 엔터를 보낸다. 빠른 문자 입력 직후 엔터가 TUI의 붙여넣기 개행으로
먹히는 것을 막기 위해 붙여넣기 경계를 명시한다. 제출할 때는 복사 모드도 먼저 빠져나온다.
`--json` 결과의 `delivery`는 `typed` / `enter-sent` / `queued` / `failed`이고,
`enterSent`는 엔터 전송 여부다. **에이전트의 작업 수락·완료를 뜻하지 않는다.** 백엔드의
회신도 엔터 전송·생략·확인 불가를 구분한다. `node` 등 실행기로 보이는 대상은 터미널의
전면 프로세스 argv로 알려진 에이전트 실행 파일을 확인하며, 타이틀로 엔터를 허용하지 않는다.

기계를 넘는 `itl send`는 기본 70초 동안 요청 ID별 결과를 기다린다(`--wait 0`은 비동기
전달). 표식 출력 대신 tmux 우편함을 쓰므로 브라우저가 붙어 있지 않아도 된다. 우편함과
처리 중인 요청 ID는 tmux의 한 명령 큐에서 검사·기록하여 연속 요청이 앞선 내용을
덮어쓰지 못하게 한다. 백엔드는 전달 성공·실패를 **발신 세션의 신원**으로 되돌려 기록하고
tmux `wait-for` 신호로 CLI를 깨운다. 주소가 바뀌어도 결과가 다른 팬으로 가지 않는다.
확인 시간이 지나면 종료 코드 4와 `delivery=unknown`이다. 자동 재전송하지 말고 원래
발신 팬에서 `itl receipt <요청 ID>`로 확인한다. 세션에는 최근 결과 64개가 남는다.

`itl send 1.2 '…'` 로 다른 탭(다른 기계여도)의 팬에 말을 넣는다. 세 층이고 **크리덴셜을
호스트로 내보내지 않는다**는 것이 설계의 전부다.

**에이전트 사용 순서:** `itl doctor` → `itl list` → `itl send <주소> '내용'`.
기본 탐색은 `$TMUX`의 서버만 사용한다. 샌드박스가 디렉터리 열람이나 다른 서버 접속을
막아도 현재 서버만 허용되어 있으면 동작한다. tmux 밖에서는 사용자 소켓 전체를 탐색한다.
`itl list --all`은 전체 서버, `itl --socket /절대/경로 list`는 지정한 서버만 조회한다.
명시한 소켓에서 못 찾은 주소는 다른 서버나 백엔드로 넘기지 않는다.
중복된 앱 주소도 백엔드로 우회하지 않고 거부한다. 사람용 `itl list` 의 ADDR 만 보낼
주소다. `-` 와 `?` 에는 보내지 않는다. `itl whoami` 는 앱 주소가 없으면 세션 번호를
찍지 않고 끝난다. 그 번호로 추측해 보내지 않는다. 같은 기계에서 앱 주소가 하나만
맞으면 그 `@pane_addr` 가 이긴다(백엔드 주소록과 다시 대조하지 않는다). 그 스탬프가
유일하지만 낡았으면 그 팬으로 간다. 겹친 주소는 고르지 않고, 다른 번호를 제시하지
않는다.
백엔드의 로컬 배달은 `TmuxManager`의 소켓명과 `TMUX_TMPDIR`로 앱 소켓을 명시한다.
백엔드를 시작한 셸의 `TMUX`를 대상 선택에 사용하지 않는다.

`tmux_context_stale`은 낡은 `TMUX/TMUX_PANE`이다. 앱에서 터미널을 다시 열고 새 셸에서
실행해야 한다. 팬 번호를 추측하여 바꿔서는 안 된다. 열쇠·우편함·결과 조회 전에 정확한 팬의
존재를 확인하며, `display-message`의 성공 코드만 믿지 않는다(없는 팬에도 빈 출력으로 0).
결과 조회의 확정적인 권한·연결 오류는 70~90초 기다리지 않고 즉시 종료한다.

`tmux 소켓 접근 거부`가 전달 전 발생하면 그 요청은 전달되지 않았다.
전달 후 오류는 `handedOff=true`, 종료 코드 4로 결과 미확인을 유지한다.
`itl --json sandbox-config` 는 tmux 에 접속하지 않고 현재 `$TMUX` 소켓에 맞는 Codex
권한 설정을 출력한다. 호스트의 `~/.codex/config.toml`에 병합하고 새 Codex 세션을 시작한 뒤
`itl whoami`로 접근을 확인한다. 같은 샌드박스 안에서 `itl send`/`list`/`whoami`를 반복해도
권한은 바뀌지 않는다. `sandbox_mode` 또는 실행 옵션 `--sandbox`/`--yolo`가 설정되어 있으면
권한 프로필이 적용되지 않으므로 함께 정리해야 한다. `열쇠가 없다`는 그다음 단계의 오류이며,
소켓 접근 거부와 혼동하면 안 된다.

| 층 | 파일 | 하는 일 |
|---|---|---|
| 한 기계 안 | `backend/cli/itl` | 현재 tmux 서버 탐색, 명시적 소켓 선택·전체 탐색 지원. `doctor`/`list`/`whoami`/`send`/`read`, stdlib only 단일 파일 |
| 기계 넘기 | `backend/itl_router.py` | 이미 인증된 SSH 로 itl 을 **stdin 으로 밀어** 원격에서 1회 실행 — 설치 0 |
| 팬 → 백엔드 ① | `backend/itl_channel.py` | PTY 에 찍힌 `__ITL_SEND__ {…}` 를 브리지가 줍는다 |
| 팬 → 백엔드 ② | tmux 옵션 `@itl_outbox` | **붙어 있지 않아도** 되는 통로. 기존 1.5초 폴링이 걷어 간다 |

⚠️ **표식만으로는 안 된다 — 브리지가 없으면 아무도 안 읽는다.** 스캐너는 그 팬의 **WS
브리지 안에** 산다. 브라우저가 그 탭에 붙어 있지 않으면 브리지가 아예 없고, 찍힌 표식은
그대로 사라진다(로그도 안 남는다). 배경에서 도는 에이전트가 정확히 그 상태다 — 실제로
"보냈는데 안 갔다, 확인할 방법도 없다" 의 원인이 이것이었다(2026-09-03 실측: 보내는 팬이
`attached=0` 이었다).

→ **우편함(`@itl_outbox`)이 그 조건을 없앤다.** `itl` 이 표식을 찍으면서 같은 JSON 을 tmux
사용자 옵션에도 세우고, 에이전트 상태 폴링이 **같은 tmux 호출의 칸 하나**로 걷어 간다
(왕복 0). 걷은 쪽은 **먼저 비우고** 배달한다 — 배달이 느리면 다음 틱이 같은 통을 또 집는다.
- 🔐 우편함은 표식보다 **더** 믿을 만하다: 화면에 찍는 것은 그 팬을 지나가는 어떤 출력이든
  할 수 있지만, tmux 옵션을 세우려면 그 소켓에 닿아야 한다(같은 OS 사용자). 그래서 여기엔
  열쇠를 요구하지 않는다.
- ⚠️ **둘 다 나가므로 중복을 접어야 한다.** 붙어 있는 팬은 표식과 우편함으로 같은 것을 두 번
  보낸다 → 라우터가 `(보낸팬, n)` 으로 접는다. 난수가 없으면(옛 클라이언트) 접지 않는다.
- **원격 팬이 보내는 것도 된다**(`remote_outbox.py`, 2026-09-03). 그쪽 tmux 는 남의 기계라
  위 폴링이 못 보므로, 탭 상태에 원격 팬이 있는 호스트만 **호스트당 왕복 하나**로 훑어
  비우고 걷는다(`ssh_pool` 로 연결 재사용, 보는 사람 있으면 5s·없으면 30s).
  - ⚠️ **비우는 것과 걷는 것이 한 명령 안에 있어야 한다.** 나누면 다음 주기가 같은 통을 또 집는다.
  - ⚠️ **Tailscale 호스트도 걷는다.** `ssh_pool` 을 직접 열면 `open_connection` 이 tailscale
    인증을 몰라 던져 그 호스트는 한 번도 안 걷혔다(조용히). `run_remote_cmd_pooled` 가 갈래를
    안다. 그리고 같은 왕복에 그 호스트 세션들의 `@pane_addr` 를 다시 새긴다 — 붙어 있지 않은
    팬·Tailscale 팬은 브리지 stamp 가 닿지 않아 번호가 밀리면 낡은 주소가 남고, 그 호스트에서
    `itl send 1.3` 은 로컬 탐색이 그 옵션으로 먼저 푸니 엉뚱한 팬에 Enter 까지 눌린다.
  - ⚠️ **붙어 있어도 비운다.** 한때 "붙어 있으면 브리지가 처리하니 건너뛴다" 로 짰는데,
    `itl` 은 **언제나 두 통로로** 내보내므로 그 통이 영영 안 비워진다 → 나중에 옛말로
    되살아난다. 겹치는 것은 라우터의 nonce 가 접는다.
  - ⚠️ **우편함 본문의 `$` 는 `\u0024` 로 싣는다**(2026-11-24). tmux 가 옵션을 세우는 명령에서
    `$NAME` 을 펼쳐 `a$b` 는 `a` 로, `${x}` 는 `\${x}`(잘못된 JSON)로 남았고, 백엔드는 그 통을
    **조용히 버렸다.** 버린 통은 발신 팬의 `@itl_pending` 을 영영 안 풀어 그 팬의 기계 밖 전송이
    전부 "처리 중인 요청이 있다" 로 막혔다(실측: 하루). 그래서 못 읽은 통도 `reject_outbox` 가
    요청 ID 를 찾아 실패로 기록한다. 버리는 길을 새로 만들면 **잠금을 푸는지**부터 본다.
  - ⚠️ **tmux `-F` 는 `\t` 를 안 풀어 준다.** 큰따옴표 안의 `\t` 는 두 글자로 나가고 `read` 가
    못 쪼개 **아무것도 안 걷힌다 — 조용히.** 실제로 이걸로 한 번 헛돌았다. 진짜 탭을 박는다.
- ⚠️ **설치된 `itl` 은 낡는다 — 그리고 화면이 그걸 말해야 한다.** 배달 경로는 매번 현재
  파일을 stdin 으로 밀지만, 호스트에 **설치된** 사본은 그때 그 판본이다. 우편함이 없는 옛
  사본은 표식만 찍고 조용히 끝나는데 화면은 "설치됨" 초록불이었다 — 갱신할 이유를 볼 수가
  없다. 그래서 확인 명령이 **지문(sha256)** 을 함께 찍고, 백엔드가 지금 밀 파일과 비교해
  `outdated` 를 붙인다(`host_tools.is_outdated`). 화면은 "옛 버전" 칩 + [업데이트] 버튼.
  - ⚠️ 확인 명령은 여전히 **그 도구를 실행하지 않는다** — `command -v` 로 자리를 찾고
    `sha256sum` 으로 읽기만 한다(이 파일 머리말의 규칙 2).
  - ⚠️ **지문을 못 읽으면 `None`(모름)이지 "최신" 이 아니다.** `sha256sum` 이 없는 기계가
    있다. 모르는 것을 최신으로 그리면 그 호스트는 영영 안 고쳐진다.
- 이름이 세 곳에 있다: `cli/itl` · `itl_channel.OUTBOX_OPTION` · `PANE_FORMAT`. 어긋나면
  조용히 아무 일도 안 일어난다 — `test_우편함_옵션_이름이_세_곳에서_같다` 가 잠근다.

🔐 **표식에는 팬의 열쇠가 있어야 한다**(`backend/itl_key.py`). 처음 판에는 없었고, 그러면
**PTY 에 도달하는 어떤 바이트든 발신자**였다 — `curl` 한 웹 페이지, `cat` 한 README, 뚫린
호스트의 셸 출력이 다른 팬(이 서버 포함)에 명령을 넣고 Enter 까지 눌렀다.
**원격 tmux 팬도 자기 주소를 안다**(`itl whoami` → `1.2`). 번호를 세는 곳은 여전히
`pane_targets.build_targets` 하나이고, 배달만 두 시점으로 나뉜다:
① **붙을 때** 부트스트랩 명령에 `@pane_addr` 를 얹는다(왕복 0). ② **번호가 밀리면**
`remote_panes` 레지스트리가 그 팬의 **살아 있는 SSH 연결**로 다시 쓴다 — 새 채널 하나라
핸드셰이크가 없다.
- ⚠️ **둘은 한 쌍이다.** ①만으론 팬을 닫는 순간 낡고, ②만으론 **갓 만든 팬이 빈 주소**로
  남는다(클라이언트가 WS 를 먼저 열고 탭 상태 저장은 그 뒤에 온다).
- ⚠️ **성공만 캐시한다**(`_stamped_remote`). 실패는 "안 붙어 있었다" 라서 다시 해야 한다.
  붙는 순간에는 `note_attached` 로 캐시를 맞춘다 — 새 세션은 옵션을 안 들고 뜨므로
  "이미 새겼다" 가 남아 있으면 영영 빈 주소다.
- ⚠️ **레지스트리 해제는 신원을 확인한다.** 재접속은 새 브리지를 먼저 만들므로 blind pop
  이면 살아 있는 항목이 지워진다.
- ⚠️ 라우트가 센 세션 이름과 브리지가 센 이름이 갈리면 stamp 가 영영 안 걸리는데 **아무것도
  실패하지 않는다** → 갈리면 `logger.warning` 으로 시끄럽게 만든다.
- ⚠️ **Tailscale 호스트는 ①만이다.** 그 브리지는 `tailscale ssh` 를 PTY 프로세스로 띄워
  재사용할 asyncssh 연결이 없다(`stamp_pane_addr` 가 언제나 False). 번호가 밀리면 다음
  attach 까지 낡아 있다 — 라벨 하나에 SSH 를 새로 열 값은 아니다.
- ⚠️ **원격 맨 셸(`none`) 팬은 이 기능의 대상이 아니다.** 새길 tmux 옵션이 없다.

- 열쇠는 `HMAC(data/.itl-secret, scope)` 로 **파생**한다(저장 안 함). tmux 세션은 백엔드보다
  오래 사니 프로세스 난수로는 재시작마다 전부 끊긴다. 로컬 tmux 는 `@itl_key` 옵션
  (`create_session` + lifespan 재도장), 원격 tmux 는 부트스트랩이 같은 옵션을 새기고, 로컬
  맨 셸은 브리지가 띄우는 프로세스의 env `ITL_KEY`. **원격 맨 셸 팬은 열쇠가 없어
  못 보낸다.**
- 열쇠는 크리덴셜이 아니다. 팬 **안에서 도는 코드**는 읽을 수 있고(그 팬을 이미 쥐고 있다)
  팬을 **지나가는 출력**은 알 수 없다 — 막는 것은 정확히 그 부류다. 뚫린 호스트는 여전히
  자기 열쇠를 안다 → 그래서 아래 Enter 규칙이 따로 있다.
- 같은 줄은 한 번만 배달한다(nonce `n`). 에이전트 트랜스크립트에는 자기가 찍은 줄이 남고
  그걸 `cat` 하면 전부 재전송됐다.
- ⚠️ **표식은 줄 앞에 앵커하지 않는다.** 에이전트 TUI 가 도구 출력을 자기 상자 안에 들여쓰기
  해 찍으므로 컬럼 0 앵커는 주 사용처를 죽인다. 방어는 열쇠다.

🔐 **백엔드가 대신 보낼 때는 에이전트 팬에만 Enter 를 친다**(`--enter-if-agent`). 이 통로의
내용은 다른 기계에서 왔을 수 있다. 에이전트에 제출하면 프롬프트고, 맨 셸에 제출하면 실행이다
— 후자는 사람이 Enter 를 누른다. 사람이 직접 `itl send` 를 치면 기본은 Enter.

- ⚠️ **본문 속 개행은 Enter 다.** `send-keys -l` 로 리터럴로 넣어도 LF 바이트는 PTY 에서
  Enter 로 읽힌다 → 위 규칙이 통째로 무효가 된다. 그래서 제어문자(`[\x00-\x1f\x7f]`)를
  **스캐너·라우터·CLI 마지막 홉** 세 곳에서 다 걷는다(리뷰에서 HIGH 로 잡힌 구멍).
- ⚠️ **에이전트 판정은 타이틀이 아니라 프로세스 이름**(`pane_current_command`)이다. 타이틀은
  어떤 출력이든 OSC 0/2 로 바꿀 수 있어, 셸이 적대적 페이지를 한 번 보여주면 `claude` 가 된다.
- ⚠️ **스캐너는 절대 던지면 안 된다**(`feed_safe`). 펌프 안에서 예외가 나면 팬이 닫히거나 청크가
  화면에서 사라진다 — 웹 페이지 한 줄(`"key":"é"` 는 `compare_digest(str)` 가 raise)에 그 힘을
  주면 안 된다. 열쇠는 `[0-9a-f]{32}` 모양을 먼저 보고 bytes 로 비교한다.
- ⚠️ **스캐너는 표식 바이트만 찾는다.** `on_readable` 안에서 돌므로, 영상처럼 큰 출력을
  통째로 문자열로 디코드하면 이벤트 루프가 멈추고 프로세스가 죽는다. 표식이 있는 줄만,
  `MAX_LINE_CHARS` 까지만 디코드한다. 들고 가는 꼬리는 표식 앞조각(최대 11바이트)이거나
  아직 개행이 없는 표식 줄뿐이다.
- ⚠️ **원격 종료 코드를 읽어라.** `run_remote_cmd` 는 stdout 만 주므로 원격 "그런 팬이 없다"
  가 성공으로 읽혔다. 성공 여부가 필요한 곳은 `run_remote_cmd_full` 이다.
- **성공도 알린다**(`[itl] 8.2 로 전달됨`). ⚠️ 이게 없으면 **침묵이 두 가지**를 뜻한다 —
  잘 갔거나, 표식이 아예 안 주워졌거나. 표식 통로는 한 방향(팬 → 백엔드)이라 보낸 쪽은
  그 둘을 스스로 구별할 수 없다. 실제로 "전달됐는지 확인할 방법이 없다" 가 첫 신고였다.
  - **진단은 로그가 한다**: 성공은 `itl deliver …` (INFO), 실패는 `itl 배달 실패` (WARNING),
    열쇠 불일치는 `itl sentinel rejected` (WARNING). **셋 다 없으면 표식이 애초에 안 나갔다**
    (그 팬에 `itl` 이 없거나, 열쇠가 없어 CLI 가 거절했거나).
- **통지는 입력줄이 아니라 팬의 화면에 쓴다**(`itl notify` → `pane_tty`). ⚠️ 타이핑해 두면
  통지들이 **입력줄에 이어붙어 쌓이고** 사용자가 손으로 지워야 한다(실제로 넷이 한 줄로
  붙었다). 제출하는 것도 안 된다 — 실패 사유에는 *대상* 호스트의 stderr 가 섞일 수 있어
  발신 에이전트에 프롬프트를 주입하는 통로가 된다. 둘 다 아닌 자리가 출력이다.
- 보낸 이는 페이로드가 아니라 **브리지가 세션에서 되짚는다**(사칭 방지). 원격은
  **호스트 + 세션명**으로 — 기본 세션명 `mobile` 은 호스트마다 같다. 상한: 8192B, 10초 5회
  (표식 통로는 스캐너가, 우편함 통로는 라우터가 보낸 팬 단위로 같은 값을 건다).
  재생 억제(`_seen`)는 **파일로 남는다**(`data/.itl-seen`). tmux 세션도 화면의 표식 줄도
  백엔드보다 오래 사는데, 재시작 뒤 첫 re-attach 의 재그리기가 그 줄을 새 스캐너에 다시
  넣는다 — 메모리만 믿으면 그때 한 번 더 배달된다.
- ⚠️ **테스트는 자기가 도는 팬의 tmux 에 닿지 않는다.** pytest 를 이 앱의 팬 안에서 돌리면
  `TMUX`/`TMUX_PANE` 이 그 세션을 가리키고, `cli/itl` 의 `put_outbox` 는 그 값으로 **진짜**
  우편함을 세운다. 실제로 `send_app_addr("1.2","hi")` 를 부르는 테스트가 스위트를 돌릴 때마다
  다른 호스트의 팬 1.2 에 "hi" 를 배달했다(2026-09-06). `tests/conftest.py` 가 그 환경변수를
  지우고, 재생 파일·열쇠 파일도 tmp 로 보낸다.
- 남긴 잔존(설계로 받아들인 것): ① 뚫린 호스트는 자기 열쇠를 아므로 그 사용자의 로컬 에이전트에
  **프롬프트**를 넣을 수 있다 — 열쇠는 출처 증명이지 신뢰가 아니다. ② 원격 부트스트랩의
  `@itl_key` 는 `exec tmux` 전까지 그 호스트 `ps` 에 잠깐 보인다(Tailscale 은 이 서버 ps 에
  세션 내내). 회전은 `data/.itl-secret` 삭제 → 재시작 → 재접속. ③ 같은 기계를 호스트 행 둘로
  등록해 같은 세션에 붙으면 둘이 `@itl_key` 를 번갈아 덮어 한쪽이 "key mismatch" 로 조용히 죽는다.

**설치는 도구 메뉴에서 파일 하나로.** `host_tools.PUSHABLE` — "설치를 우리가 실행하지
않는다" 규칙의 유일한 예외다. sudo 도 프롬프트도 네트워크도 없이 `~/.local/bin/itl` 에 파일
하나를 놓고(`cat >` over SSH stdin, 배달과 같은 통로) **제거 버튼이 그 파일만 지운다.**
앱 자체의 배달에는 설치가 필요 없다. 설치가 필요한 건 사람/에이전트가 셸에서 직접 `itl` 을
칠 때뿐이다. 원격 tmux 팬이면 `whoami` 가 앱 주소까지 낸다(위 두 시점 stamp).

### 터미네이터 — 화면 도움말, 백엔드가 GLM 을 직접 부른다 (2026-11-20)

터미네이터는 이 화면을 쓰는 법을 답하고 버튼이 어디 있는지 비춰 주는 도우미다. **스스로는 아무것도
실행하지 않는다**
(`routes/terminator.py`, 패널 `components/terminator/TerminatorPanel.jsx`). 개발 일(작업 탭 열기,
역할, 보고)은 2026-11-20 에 걷어냈다. 처음엔 tmux 안의 Claude Code 세션 + MCP 였는데, 무겁고(사용자마다
상주 세션, 첫 답까지 수 초) 그 세션이 꺼진 것으로 오판되는 사고가 났다.

- **이 앱에서 백엔드가 LLM 을 부르는 유일한 곳이다**(아래 Architecture rules 의 예외). 범위가 좁은 것이
  조건이다: 도움말 본문(`backend/terminator_guide.md`)만 근거로 답하고, 파일·셸·다른 터미널에 닿는
  도구는 없다. 범위를 넓히려면 이 예외부터 다시 따진다.
- **도구 정의를 보내지 않는다.** 도구 하나만 선언해도 답이 2.6s → 6s 가 됐다. 모델은 답 끝 줄에
  `@offer:settings,hosts` · `@point:settings` 를 쓰고, `read_reply` 가 허용 id 로 거른 뒤 본문에서 지운다.
- ⚠️ **"아래로 나눠줘" 에도 직접 쪼개지 않는다.** 한때 `@do` 로 바로 실행했는데, 사용자가 원한 것은
  안내였다("직접 쪼개 버리면 어떻게 해"). 이제 어느 버튼인지 말하고(`@point`) 그 버튼을 내밀며(`@offer`)
  누르는 것은 사람이다. 모델이 그래도 `@do` 를 쓰면 offer 로 접힌다. 응답에 `did` 는 없다. 생각(thinking)도 끈다(5.6s → 1.7s).
- 동작 목록은 두 벌이다: 백엔드 `UI_ACTIONS` 와 프론트 `utils/uiActions.js`. `uiActions.test.js` 가
  같음을 잠근다. 실행은 사람이 누른 버튼이 **그 기기에서만** 한다(`iterm:ui-action` 이벤트를 쏘고
  App 이 핸들러로 옮긴다). 화면 안내 id 는 도움말의 `## 화면 안내 대상` 이 원본이다.
- **버튼을 눌러도 패널은 닫지 않는다.** 대화가 끊기는 것이 창이 겹치는 것보다 나빴다. 팔레트·설정·
  호스트는 패널(z 900) 위 층에 뜬다. ⚠️ 새로 여는 창을 더하면 그 층이 900 보다 위인지 먼저 본다
  (호스트 창이 200 이라 폰 시트에 가려졌었다). 예외는 폰에서 결과가 시트 **밑에서** 일어나는 동작뿐이고
  (`underSheet`: 새 터미널·분할·홈·빠른 입력), 그 목록은 `uiActions.js` 한 곳이 정한다.
  패널의 Esc 는 포커스가 패널 안(또는 아무 데도 없음)일 때만 닫는다. 위에 뜬 창의 Esc 가 둘 다 닫았었다.
- ⚠️ **기억은 최근 6개 메시지, 서버 메모리에만.** 지난 답은 **본문만** 돌려보낸다. 태그나 "(did …)"
  메모를 함께 돌려보냈더니 모델이 그것을 흉내 내 본문에 "(offered new-tab)" 를 적었다.
- 키와 모델은 **설정 → 일반 → 터미네이터** 에서 넣는다(`terminator_config.py`). 저장은 DB 가 아니라
  `~/.config/zai/api_key`(600, 디렉터리 700) · `terminator_model` 파일이다. 손으로 써도 같고 재시작은
  필요 없다(요청마다 읽는다). 저장소·이미지·compose 에는 두지 않는다.
  - ⚠️ **키는 쓰기 전용이다.** API 는 끝 4자리만 돌려준다. 되돌려 주는 순간 화면·로그·캐시 어디든 샌다.
  - ⚠️ 검증을 먼저 다 하고 쓴다 — 모델이 틀렸다고 키만 반쯤 저장되면 안 된다.
  - 로그인한 사람은 누구나 바꿀 수 있다. 워커처럼 여럿이 쓰는 인스턴스에서는 그 사람들 모두가 키 주인과
    같은 권한이다(원래 셸에서 그 파일을 읽을 수 있다).
- `itl action split-right|split-down` · `itl spotlight` · `itl open` 은 itl 의 일반 기능으로 남아 있다
  (에이전트가 쓸 수 있다). 터미네이터는 이제 itl 을 거치지 않는다.

⚠️ **격리 인스턴스는 저장소 안에서 띄우면 격리가 안 된다.** `main.py` 가 `<프로젝트>/.env` 를
`override=True` 로 읽어서, env 로 준 `DB_PATH`·`WORKSPACE_ROOT`·`TMUX_SOCKET_NAME` 을 **운영 값으로
덮는다.** 실제로 그렇게 띄웠다가 운영 DB 에 시작 정리(사용 시간 행 닫기)가 한 번 돌았다. `backend/` 를
`.env` 없는 곳에 **복사해서** 띄우고, 로그의 `WORKSPACE_ROOT =` 줄로 격리됐는지 먼저 확인한다.

## 호스트에 도구 깔기 — 목록은 데이터고, 설치는 터미널에서 한다 (2026-09-01)

이 앱은 오래 **자기 것 두 개**(itl CLI · 리모트 에이전트)만 설치할 줄 알았다. 그건
거꾸로다 — 기계도 셸도 사용자의 것이다. 지금은 목록이 코드가 아니라 데이터다:
내장 둘(**tmux** — 이 앱이 세션을 맡기는 멀티플렉서라 들어 있는 것이지 "우리 것" 이라서가
아니다 — 와 **itl**)과, 사용자가 쓰는 만큼.

`backend/host_tools.py`(카탈로그·프로브) · `routes/tools.py` · `db/tools.py` ·
프론트 `ToolsModal` + `hooks/useTools` + `utils/paneTyping`. 진입은 호스트/로컬 카드의 📦.

- **설치를 우리가 실행하지 않는다.** 그 기계의 터미널을 새로 열어 명령을 타이핑하고
  **엔터는 사용자가** 누른다. 헤드리스 `ssh host 'curl … | sh'` 는 sudo 프롬프트·진행
  표시·Ctrl-C 를 전부 조용한 멈춤으로 바꾼다. 그리고 이 방식이라 이 기능은 **새 권한을
  만들지 않는다** — 사용자가 직접 칠 수 있는 것을 대신 친다.
- ⚠️ **확인 명령은 그 도구를 실행하지 않는 것이 규칙이다.** `command -v x` 는 되고
  `x --version` 은 안 된다 — 모르는 플래그를 만나면 TUI 를 띄우는 프로그램이 있고
  (맨 `tmux` 가 그렇다: 인자 없이 부르면 서버와 세션이 뜬다), tty 가 없는 확인
  경로에서 그러면 상한까지 매달린다. `test_host_tools` 가 내장 목록을 그 규칙으로 잠근다.
- ⚠️ **"WS 가 열렸다" 는 "셸이 프롬프트에 있다" 가 아니다.** 새 pane 의 WS 는 tmux attach
  순간 열리는데 셸은 아직 rc 를 돈다. 실제로 oh-my-zsh 의 `[Y/n]` 이 첫 글자 `c` 를 먹고
  `url -fsSL … | sh` 만 남아 `command not found` 가 났다 — 그리고 앱은 **성공했다고 믿었다.**
  `utils/paneTyping.js` 는 이제 ① 입력 줄이 조용해질 때까지 기다리고 ② 보낸 뒤 **커서가
  앉은 입력 줄**이 그 명령으로 끝나는지 확인한다. 실패하면 클립보드에 넣고 그렇게 말한다.
  - ⚠️ **확인은 `endsWith` 여야 한다.** 먹힌 글자까지 화면에는 그대로 에코되므로 화면
    검색(`includes`)은 통과한다. `getInputLine()`(useTerminalApi)이 그 줄을 준다.
- ⚠️ **못 물어본 것은 `installed: null`** 이다. 못 닿은 호스트를 "안 깔림" 으로 그리면
  사용자는 실패할 설치 버튼을 누른다.
- ⚠️ 확인 스크립트의 프레이밍 표식은 **요청마다 난수**다. 프로브는 그 도구가 찍는 것을
  그대로 흘려보내므로, 고정 표식이면 그 출력이 다음 도구의 판정을 위조할 수 있다.
- **호스트당 왕복 하나. 화면을 열 때만 부른다**(폴링 아님). `~/.local/bin` 을 PATH 에
  얹고 확인한다 — 비대화형 SSH 셸에는 없는데 설치물은 거기 앉는다.
- 새 탭에 타이핑할 때는 pane id 가 아니라 **탭 id** 로 찾는다(`utils/paneTyping`).
  pane id 는 `setTabs` 안에서 만들어져 밖에서는 알 수 없다.

### pane 우상단 주소 배지는 걷어냈다 (2026-09-01)

단계적으로 사라졌다. 먼저 이름·복사 버튼·접기 핸들이 빠졌고(그 복사는
`tmux -L … attach -t '=…'` + `send-keys` 안내가 붙은 **남의 에이전트에게 건네는 핸들**
이었다 — itl · 세션 간 명령 전달이 사라지며 무의미해졌다, `utils/sessionTarget.js` 삭제),
남아 있던 번호 배지(`PaneAddressLabel`)도 지웠다.

**주소 자체가 필요 없어진 게 아니다.** "옆에 2번한테 시켜" 라고 말하려면 자기 주소를
자기가 볼 수 있어야 하고, 그건 **하단 tmux 상태바의 `[1.2]`** 가 이미 한다(`@pane_addr`,
위의 상태바 절). 같은 값을 두 곳에 그릴 이유가 없었고, 그중 하나는 터미널 출력의 우상단을
덮고 있었다. 되살릴 일이 생기면 `pointerEvents: none` 이 조건이었다는 것만 기억할 것 —
읽는 것이지 누르는 것이 아니다.

### 리모트 에이전트 · 기기 알림은 없앴다 (2026-09-01) — itl 은 되살아났다 (09-02)

호스트에 심던 리모트 에이전트, 텔레그램·웹 푸시 알림, MCP 를 통째로 걷어냈다. `itl`
CLI 는 하루 뒤 **다른 모양으로** 돌아왔다(위 "itl" 절). tmux 팬 사이의 통신은 itl 이 한다.

같이 사라진 것 — **되돌리려면 이걸 다시 만들어야 한다**:

| 없어진 것 | 지금 |
|---|---|
| 원격 pane 의 상태(안 보고 있을 때) | 브라우저가 붙어 있는 동안만 xterm 타이틀 피드로 들어온다 |
| 텔레그램/웹푸시 완료 알림 · 폰에서 명령 넣기 | 없다 |
| 터미널 간 명령 전달 · 커맨드 히스토리의 "다른 세션으로 보내기" | 없다 |
| 원격 tmux 목록·kill 의 리모트 경로 | **SSH 만.** 목록은 캐시를 지나므로 화면이 과거를 그릴 수 있다 |

⚠️ 그래서 **죽이기 직전의 재판정**(`assert_not_attached` → 409)이 더 중요해졌다.
목록이 60초 낡을 수 있는데, 붙어 있는 세션을 지우라고 내미는 화면에서 그것만이
"쓰던 세션이 같이 죽는" 사고를 막는다. `test_kill_attached_session` 이 잠근다.

⚠️ **에이전트 설정에 남는 죽은 MCP 항목을 지운다**(`agent_mcp_cleanup`, lifespan 에서
멱등 실행). 안 지우면 이 기계에서 에이전트를 띄울 때마다 **지워진 파일**을 가리키는
서버가 뜨려다 실패한다. 우리가 쓴 항목(`args` 가 `itl_mcp.py` 로 끝나는 것)만 지우고
사람이 손으로 적은 것은 놔둔다. **원격 호스트는 자동으로 못 지운다** — 부팅마다 호스트
수만큼 SSH 를 태워야 해서다. 그쪽은 사람이 한 줄로:
`rm -f ~/.local/bin/itl ~/.local/bin/itl_mcp*.py; claude mcp remove itl`

## iOS 주소창 밑 진행바 = 페이지가 소유한 "끝나지 않는 요청" (2026-08-11)

사파리에서 주소창 아래 파란 진행바가 10%쯤에서 멈춘 채 남고, **간헐적으로 다시 뜬다**.
브라우저 UI 라 우리 CSS 로는 못 건드린다. 원인은 EventSource — 응답이 끝나지 않는 HTTP
요청이라 사파리가 "아직 로딩 중인 서브리소스" 로 센다.

- **`load` 이후로 미루는 회피는 첫 연결만 덮는다.** 터널이 SSE 를 끊을 때마다 새 스트림이
  열리고 그때마다 바가 돌아온다 — "간헐적" 의 정체가 이것이다. 타이밍으로는 못 고친다.
- 그래서 **스트림을 워커가 든다**(`workers/sseWorker.js` + `utils/eventStream.js`).
  워커의 요청은 문서 로드 진행에 포함되지 않는다.
- ⚠️ **워커로 넘기는 것은 스트림뿐이다.** 티켓 발급·백오프·단일 연결 불변식은 메인
  스레드에 남는다 — [[project_sse_reconnect_storm]] 이력이 있는 로직이고, 스레드 경계로
  쪼개면 그게 **둘**이 된다(그게 정확히 그때 터진 사고다).
- 폴백은 조용히: Worker 없음 / 워커 안 EventSource 없음(사파리 16.4 이전) / 생성 차단이면
  예전처럼 페이지에서 연다. 한 번 실패하면 그 세션 동안 재시도하지 않는다.
  **진행바는 미관 문제지 동기화보다 우선일 수 없다.**

### 진행바가 여전히 뜬다면 — 매달린 fetch 를 찾아라 (2026-08-14)

스트림을 워커로 옮긴 뒤에도 진행바가 **간간이** 20%쯤에서 멈춰 있었다. 워커가 안 도는 게
아니라, **끝나지 않는 요청이 하나 더 있었다**:

- ⚠️ **워커가 든 건 스트림뿐이다.** 그 앞의 `POST /api/sse-ticket` 은 여전히 **페이지가**
  쏜다(티켓 발급은 메인 스레드에 남긴다는 그 규칙의 대가다). 그리고 SSE 재연결마다 다시
  쏜다 — "간간이" 의 정체.
- 게다가 폴링 fetch(git status, cwd batch, tab-state, snippets…)에 **타임아웃이 하나도
  없었다.** 공유 터널이 깜빡이면(로그의 재연결 클러스터가 그 순간이다) 그 요청들은
  **영원히 매달린다.**

매달린 요청은 세 가지를 동시에 망가뜨린다: ① iOS 진행바가 붙박이가 되고(새로고침 말곤
탈출구 없음) ② wedge 된 HTTP/2 풀의 슬롯을 계속 물고 있어 **wedge 를 악화시키고**
③ promise 가 영영 안 풀려 **그 폴러가 조용히 멈춘다**(변화가 없는 것처럼 보인다).

→ `utils/apiFetch.js` — 기본 15초 마감시한. `timeoutMs: 0` 으로 예외(업로드·git push 처럼
길이가 정해지지 않은 것). SSE 티켓은 8초(어차피 재연결 사다리를 탄다).
`AbortSignal.timeout` 은 사파리 16+ 라 **AbortController 폴백이 있다** — 구형 iOS 가
정확히 워커 SSE 도 폴백하는 그 브라우저라 여기서 빠지면 안 된다.

**규칙: 배경/폴링 fetch 에 마감시한이 없으면 그건 버그다.** 실패는 호출부가 이미 다룰 줄
아는 상태다(직전 값 유지 + 다음 주기 재시도). 매달리는 것만이 다룰 수 없는 상태다.

같은 함정의 일반형: **화면에 보이는 브라우저 UI 이상 증상을 CSS 문제로 보지 마라.**
대개는 우리가 연 연결·요청의 수명이 원인이다.

## 하단 빈틈 — 높이를 JS 로 재지 마라 (2026-09-02)

폰에서 퀵바 아래로 검은 띠가 남았다. **"처음 들어오면 보이고 나중엔 괜찮아진다"** 가
이 병의 지문이다 — 어딘가에 낡은 높이가 굳어 있고, 나중 이벤트가 그걸 고친다는 뜻.

앱 컨테이너는 `var(--vvh)` 였고 `--vvh` 는 `visualViewport.height` 를 JS 로 재서 넣었다.
**그 값은 반드시 언젠가 낡는다:**
- iOS 는 주소창 접힘 **애니메이션 중간값**으로 마지막 resize 를 쏘고 끝내기도 한다.
- 앱 전환·bfcache 복원은 **이벤트 없이** 크롬 높이만 바꿔 놓는다.
- `window.resize` 만 오고 `visualViewport.resize` 는 안 오는 조합이 있다.

낡은 값이 실제보다 작으면 그 차이가 그대로 띠다.

**규칙: 평소에는 `--vvh` 를 걸지 않는다.** CSS `100dvh` 는 브라우저가 매 프레임 직접
계산하므로 낡을 수가 없다. 변수는 **dvh 가 모르는 것 — 키보드가 올라온 상태**에만 건다.

⚠️ **키보드 판정은 픽셀이 아니라 비율이다**(`KEYBOARD_MAX_VISIBLE_RATIO = 0.7`).
"150px 이상 벌어지면 키보드" 로 잡았다가 **첫 진입의 펼쳐진 주소창(79.6%)이 걸렸다** —
정확히 위의 "처음엔 보이는데 스크롤하면 사라진다" 가 그때 났다. 크롬은 가시 영역을
80% 이상 남기고 키보드는 60% 아래로 떨어뜨린다. 기기가 크면 크롬의 절대 픽셀도 커진다.

⚠️ **`visibilitychange` 는 숨겨질 때도 발화한다.** 그 순간의 `visualViewport.height` 는
0 이거나 직전 프레임의 찌꺼기다. 그걸 쓰면 컨테이너가 접혀 **하단 툴바가 통째로 사라진다**
(실제로 그렇게 만들었다). 보이게 될 때만 읽고, 말이 안 되는 높이(<120px)는 무시한다.

⚠️ **리스너 등록은 `const` 선언 뒤여야 한다.** TDZ 라 위에서 부르면 마운트가 죽는다 —
이 파일을 고치면서 두 번 만들었다.

`hooks/useViewport.test.jsx` 가 이 전부를 잠근다. 원래 이 훅에는 테스트가 **하나도 없었고**,
폰에서만 보이는 병이라 그래서 오래갔다.

## 하단 틈 — CSS 로 고치려 들지 마라 (2026-09-02)

폰에서 **강력 새로고침으로 들어오면** 화면 아래에 빈 띠가 남고 퀵바가 떠오른다. 키보드를
올렸다 내리면 낫는다. 주소를 쳐서 들어오면 안 난다.

**우리 코드가 아니다.** 리액트·폰트·SW·우리 CSS 가 하나도 없는 빈 페이지에서도 똑같이 나고,
높이 방식 네 가지(`fixed;inset:0` · `100dvh` · `100%` · `100svh`)가 **전부 같은 자리에서**
잘린다. 사파리에서만 나고 브레이브·오리온(같은 WebKit)에서는 안 난다.
전문과 실패한 시도 목록: **[docs/notes/mobile-viewport-gap.md](docs/notes/mobile-viewport-gap.md)**

⚠️ **페이지 안에서 감지할 수 없다.** 정상 상태와 `vv/inner/cw/off/pageTop/scrollY/screenY`
가 전부 같다(키보드로 고친 직후에도 동일). 조건부 보정·조건부 새로고침을 걸 방법이 없다.

그래서 지켜야 할 것은 **이 병을 악화시키지 않는 것** 셋뿐이다:

- ⚠️ **`#root` 는 `position: fixed; inset: 0` 이다.** 정적 배치로 바꿨다가 앱이 상단 크롬
  뒤로 딸려 올라가 **탭바가 화면 밖으로** 나갔다(그날의 가장 큰 사고). 규칙은 `index.html`
  부트 CSS 와 `App.jsx` 의 `<style>` **두 벌**이다 — 한쪽만 고치면 첫 페인트만 어긋난다.
- ⚠️ **`--vvh` 는 키보드일 때만 건다.** 평소에 걸면 그 값이 한 프레임만 낡아도 그 차이가
  그대로 띠다. 상자는 `height: 100%` 로 꽉 채운다 — 재지 않으면 낡을 수도 없다.
  판정 기준은 **지금까지 본 가장 큰 레이아웃 뷰포트**(전환 중 `innerHeight` 가 줄어 보여
  키보드를 놓친 실측이 있다).
- **`html, body` 는 테마 배경색으로 칠한다.** 그 띠는 페이지 상자 **바깥**이라 앱이 못 그린다 —
  캔버스 색만 우리 것이다. 부트 CSS 의 기본색도 기본 테마와 맞춘다(로딩 화면에서 보인다).

⚠️ **폰트 `preload` 는 로드 완료를 붙잡는다.** 한때 TTF 두 벌(4.2MB)이 임계 경로였다.
지금은 woff2 + Regular 하나만 preload(892KB). 여기에 다시 얹지 마라.

## xterm IME — 숨은 textarea 를 입력 버퍼로 믿지 마라 (2026-09-17)

xterm 6.0.0 은 `screenReaderMode: false` 여도 대문자·공백·IME 확정 문자열을 숨은 textarea 에
남길 수 있다. Windows IME 가 조합 밖에서 `keyCode=229` 를 보내면 xterm 의 지연 diff 가 그
잔여 문자열이나 빠르게 들어온 이웃 키를 새 입력으로 다시 내보낸다. 실제로 한글 입력 중 물리
영문 키와 수십 글자의 이전 문자열이 PTY 에 주입됐다.

- `isComposing=true` 인 키는 `attachTerminalInteractions` 에서 xterm 으로 보내지 않는다.
- 데스크톱은 `attachImeTextareaGuard` 가 native handler 뒤 keyup/compositionend 에서 textarea 를
  비운다. `229` snapshot 전에는 오래된 값만 먼저 제거한다.
- **compositionend 와 xterm 의 0ms finalize 사이에서 동기 clear 하지 않는다.** 확정 한글 자체가
  사라진다.
- **screenReaderMode 에서는 비우지 않는다.** 누적 textarea 는 스크린리더가 읽는 접근성 상태다.
- iOS 는 `attachIosHangulInput` 이 전담한다. 그 브리지가 active 면 desktop guard 를 붙이지 않는다.

회귀 테스트는 `attachImeTextareaGuard.test.js` 와 `attachTerminalInteractions.test.js`, 실제 xterm
검증은 Chromium 에서 영문 1회·한글 조합 1회·`229` 잔여 재생 차단을 함께 본다.

## 클립보드 · 팝업 닫기 — 모바일에서 조용히 죽던 두 규칙 (2026-08-11)

**클립보드 구현은 `utils/clipboard.js` 하나다.** 아이폰에서 "복사 눌러도 안 붙는다" 의 원인:

- `navigator.clipboard` 는 **비보안 오리진에서 아예 없다**(plain-http LAN 주소). 인앱
  웹뷰(메신저의 그 "열기" 버튼)에서는 있어도 reject 될 수 있다. 폴백 없이 부르면
  예외만 나고 화면은 아무 말도 안 한다 — 실제로 모바일 툴바 복사가 그 상태였다.
- **iOS 는 `textarea.select()` 를 무시한다.** `Range` + `setSelectionRange` 로 잡아야 하고,
  대상 요소가 **화면 밖(`top:-9999px`)이거나 완전 투명이면 복사 자체를 거부한다.**
  1×1 px, `opacity:0.01`, 뷰포트 안 — 이게 실제로 통과하는 조합이다.
- 결과를 **boolean 으로 돌려준다.** 실패했는데 "복사됨" 체크를 띄우면 거짓말이고, 사용자는
  붙여넣기를 시도한 뒤에야 안다. 전부 실패하면 텍스트를 선택해 두고 "길게 눌러 복사" 를 띄운다.

**팝업 바깥 닫기는 `hooks/useDismissOnOutside` 하나다 — `pointerdown` 을 캡처 단계에서 듣는다.**
`mousedown`/`touchstart` 는 document 까지 못 오는 길이 둘이나 있다: 터미널 오버레이가
`touchstart` 를 `preventDefault` 하면 합성 mousedown 이 통째로 사라지고, React 핸들러의
`stopPropagation()` 은 네이티브 이벤트까지 멈춘다. `pointerdown` 은 touchstart 와 별개
이벤트이고 document 캡처는 그 무엇보다 먼저 돌아, 어떤 컴포넌트도 실수로 메뉴를 못 닫게
만들 수 없다.

⚠️ **토글 버튼(`…`)은 스스로 닫아야 한다.** 바깥 감지는 그 버튼을 `ignoreSelector` 로
일부러 무시한다(안 그러면 눌러서 닫자마자 click 이 다시 연다). 그래서 핸들러가 열기만 하면
그 버튼으로는 **영영 못 닫는다** — 실제로 폰에서 그랬다. 열려 있으면 닫는 토글로 쓸 것.

**누른 표시는 전역 CSS 한 줄이다**(`main.jsx`). transform/filter 만 건드려 합성 단계에서
끝난다. iOS 는 페이지에 터치 리스너가 없으면 `:active` 를 **아예 적용하지 않으므로** 빈
`touchstart` 리스너를 하나 단다. 그리고 확인 모달은 idle 에 미리 받는다 — 탭 닫기처럼 흔한
동작이 첫 호출 때 청크를 기다리느라 "눌러도 한참 아무 일이 없어" 보였다.

## 원격 /tmp 은 "항상 쓸 수 있다" 가 아니다 — tmpfs 는 찰 수 있다 (2026-08-14)

한 호스트에서 이미지 붙여넣기가 `SFTP upload failed: Failure` 로 죽고, **같은 호스트에
붙어 있던 다른 에이전트 세션은 Bash 도구가 통째로 죽었다**(`echo ok` 가 exit 1, stdout
자체가 안 옴, `date > 파일` 은 파일만 만들어지고 내용이 비어 있음).

**원인 하나가 둘을 다 설명한다: 그 호스트의 `/tmp` 이 tmpfs 인데 가득 찼다.**

| 시각 | /tmp | 셸로 `date > /tmp/x` |
|---|---|---|
| 12:37 | 50G / 62G (81%), 스왑 8G/8G | **생성 실패** |
| 12:38 | 8G / 62G (13%) | exit=0 |

- **`touch` 는 되는데 쓰기만 실패한다** — 파일 생성은 inode 만 필요하고 쓰기는 데이터
  페이지가 필요하다. "파일은 생겼는데 비어 있다" 가 이 상태의 지문이다.
- **`df` 의 Avail 을 믿지 마라.** tmpfs 의 Avail 은 마운트 크기 한도지 실제 가용
  메모리가 아니다. RAM+스왑이 마르면 13G "여유" 로 보여도 쓰기가 ENOSPC 다.
- 에이전트 툴 레이어가 죽은 이유도 같다 — 명령 출력을 `/tmp` 임시 파일로 받아 읽는다.
- 그때 범인은 4일째 떠 있던 ComfyUI(RSS 39GB)였다. 스왑은 100%.

**진단 순서:** 원격 쓰기가 이상하면 `df -h /tmp` 와 `free -h` 를 **같이** 본다. tmpfs 면
`du` 합계와 `df` 사용량이 크게 어긋나는지도(= 삭제됐는데 열려 있는 파일) 확인한다.

⚠️ **일시적인 실패를 영구 결론으로 굳히지 마라.** `routes/files_write.py` 의 붙여넣기
폴더 캐시에 TTL(30분)이 있는 이유가 이것이다 — /tmp 가 회복되면 다시 /tmp 로 돌아가야
한다. 홈 폴백(`~/.iterminallist-paste`)은 재부팅에도 안 지워지는 자리다.

## 업로드가 막히는 것은 파일 문제가 아니다 — 그리고 WS 는 그때도 살아 있다 (2026-08-20)

원격 pane 에 이미지를 붙여넣었는데 실패했다. **서버에도 터널에도 요청 흔적이 0** 이었고,
새로고침하니 같은 이미지가 10초 만에 같은 호스트에 올라갔다. 파일도 그 호스트의 `/tmp` 도
멀쩡했다는 뜻이다 — 브라우저의 **공유 HTTP/2 연결이 막힌 것**뿐이다.

핵심 비대칭: **WebSocket 은 매번 새 TCP 라 그때도 멀쩡히 붙어 있다.** 그래서
"터미널은 되는데 업로드만 안 되는" 조합이 나오고, 새로고침(=새 연결 풀)이 즉시 낫게 한다.
[[project_ws_ticket_wedge_cookie_fallback]] 이 WS 에 대해 고친 그 문제의, 평범한 fetch 판이다.

네 가지를 한 세트로 고쳤다. 하나만 되돌리면 나머지가 다시 반쪽이 된다:

| 빈틈 | 규칙 |
|---|---|
| 실패하면 blob 을 버려 **다시 복사해 와야 했다** | `uploadWithRetry` 가 붙잡고 재시도(2·5·12·25s) |
| "업로드 실패" 만 말해 **파일·호스트를 의심**하게 했다 | `blocked` 를 따로 말한다 — "새로고침 후 재시도" |
| 막힌 길에 같은 fetch 를 한 번 더 쏴 **20초를 더** 태웠다 | 값싼 `/api/health` 프로브로 가른다 |
| 서버에 **아무 기록도 안 남았다**(요청이 안 갔으니) | 살아있는 **WS 로** 보고 → `log_client_error` |

- ⚠️ **보고를 HTTP 로 받으면 안 된다.** 알려야 할 상황이 바로 그 HTTP 가 막힌 때다.
  통로는 WS 하나뿐이고, 그래서 `client-error` 는 **로컬·원격 브리지 셋 모두**가 받아야
  한다(`ws_bridge` 1곳 + `host_manager` 2곳 — asyncssh/tailscale). 실제 사고가 원격
  pane 이었다 — 로컬만 받으면 바로 그 케이스를 놓친다.
- ⚠️ 제어 메시지는 **PTY 로 절대 흘리지 않는다**(처리 후 `continue`). 셸에 타이핑되면
  더 큰 사고다.
- 🔐 scope/kind 는 화이트리스트로 접고 detail 은 제어문자를 걷어낸다. 막을 것은 **새 줄을
  만드는 것**이지 문자열 검열이 아니다 — `detail=` 뒤에 남으면 그건 데이터다.
- `server`(서버가 답을 한 거절 — 원격 `/tmp` 가 찼다 등)는 **붙잡지 않는다.** 다시 보내도
  같은 답이라 60초를 더 두드리는 건 사용자 시간만 버린다. 재시도는 `blocked`/`offline` 만.

## Terminal paste destination (the rule)

**Pasted files land in `/tmp/iterminallist-paste/` on the machine the pane lives on.** Local pane → this server's `/tmp`; remote pane → that host's `/tmp`, over SFTP.

The host half matters: a remote pane given a *local* path gets a file its shell cannot open, and the paste looks like it succeeded. The frontend threads the pane's `hostId` through all four upload call sites (clipboard paste, right-click send-file, drag-drop, mobile quick-input attach).

Why `/tmp` and not the workspace: `WORKSPACE_ROOT` is the jupyterLab/notebooks directory in this deployment. Pasted images accumulating there pollute the notebook folder, and inside a git repo they get swept into commits. `/tmp` is writable on any POSIX host, needs no cleanup (cleared on reboot), and can never touch project files. Trade-off accepted: pastes do not survive a reboot and are not browsable in the file explorer. Override the local dir with `PASTE_DIR` if a deployment needs it.

Filenames are `<timestamp>-<random>-<safe-basename>`. **The timestamp alone is not enough** — dropping several files at once puts them in the same millisecond and the earlier upload is silently overwritten.

**Broadcasting an attachment to panes on different hosts uploads to each host.** One path cannot be valid on two machines, but the send already fans out per pane, so the path is swapped per pane too (`useImageAttach.resolveTextForTargets`). The image goes up once when pasted (to the focused pane's host, so the user sees a real path) and again per additional host at send time, cached so a host is never hit twice. If one host's upload fails, only that pane keeps the unusable path — the rest still send. When there is no attachment the send stays **fully synchronous**; adding an `await` to the common path costs perceptible latency.

## 붙여넣은 이미지의 토큰 — 바이트가 아니라 픽셀이다 (2026-08-24)

이 앱은 이미지를 pane 이 사는 기계의 `/tmp` 에 올리고 **경로만** 넣는다. 그 경로를
에이전트가 읽는 순간 비용이 생기고, 그 비용의 규칙은 파일 크기와 무관하다:

- API 는 **긴 변 1568 / 총 1.15M 픽셀**로 먼저 줄인 뒤 `w*h/750` 으로 청구한다.
  실측(이 저장소 트랜스크립트): **664KB PNG 와 8KB PNG 가 똑같이 1,533 tok**.
- 그래서 WebP 재인코딩은 **업로드 시간만** 아낀다(그건 그대로 가치 있다 — wedge 대응).
  그리고 긴 변 2048 → 1568 로 낮춰도 **절감은 0** 이다. 위 상한이 이미 걸리기 때문.
  실제로 줄이려면 **1.15M 픽셀 아래**로 내려가야 한다.
- ⚠️ **한 번 들어간 이미지는 그 세션이 끝날 때까지 매 요청에 다시 실린다.** 실측 38개
  세션에서 최초 242K 토큰이 **129M(533배)** 으로 재청구됐다(최악: 이미지 13장 → 요청
  1,386회 → 16.9M). **붙일 때 아낀 1토큰이 수백 배로 돌아온다** — 이 절의 근거 전부가 이것.

지금 동작(`components/terminal/terminalHelpers.js` + `utils/pasteImageOptimize.js`):

| 순서 | 무엇 | 왜 |
|---|---|---|
| 1 | 단색 여백 자동 크롭 | 축소와 달리 **글자 크기를 안 줄이면서** 픽셀만 뺀다 |
| 2 | 긴 변 **1024** 상한 | 레티나(2배) 캡처는 여기서 사실상 1:1 — 1999×1500 이 1,533 → 1,049 tok |
| 3 | WebP q0.85 재인코딩 | 바이트(업로드 시간)용 |
| 4 | 예상 토큰 표시 | 토스트와 빠른입력 하단에 `≈1,049 tok` — 비용은 **붙이는 순간에만** 조정 가능하다 |

- **크롭 판정은 썸네일(긴 변 64px)에서 한다.** 4K 붙여넣기를 원본 해상도로
  `getImageData` 하면 폰에서 33MB 를 잡는다. 되돌릴 때 여유 2px 을 준다.
- 모서리 색이 서로 다르거나 잘라낸 뒤가 원본의 5% 미만이면 **크롭을 포기**한다 —
  판정이 틀렸을 가능성이 높은 쪽에 건다.
- ⚠️ **예전 `blob.size < 768KB` 게이트가 가장 흔한 케이스를 통째로 빠뜨렸다.** 치수 상한은
  파일 크기와 무관하게 항상 적용해야 한다(재인코딩만 크기를 기준으로 판단한다).
- 디코드 못 하는 포맷(gif/svg)·`createImageBitmap` 없음 → `tokens` 는 **0 이 아니라 null**.
  0 으로 채우면 "안 든다" 와 구별되지 않는다(이 저장소의 "모른다고 적는 것이 기능" 규칙).
- 절감의 **상한은 잔존**이다: 이미지 한 장은 그 세션 내내 실려 나가므로, 이미지 작업이
  끝나면 `/clear`·`/compact` 로 컨텍스트를 비우는 것이 어떤 리사이즈보다 크게 아낀다.

## 토큰이 새는 곳은 도구 출력이 아니라 요청의 무게다 (2026-08-24)

7일 실측(요청 11,685회): 컨텍스트 재청구 **4.26G tok**, 그중 캐시 읽기 98.3%.
그런데 **도구 결과 총합은 1.3M tok(0.03%)** 이었다. 즉 출력을 줄이는 최적화는 값이 없고,
비용은 전부 "매 요청에 다시 실리는 무게" 다. 그 무게는 세션 길이를 그대로 따라간다:

| 요청 구간 | 평균 컨텍스트 |
|---|---|
| 1–50 | 91K |
| 201–500 | 317K |
| 501–1000 | 519K |
| 1000+ | **597K (6.5배)** |

상위 3개 세션이 7일 총액의 51% 였다. **따라서 가장 큰 절감은 "작업이 끝났으면 /clear"**
이고, 그걸 판단하려면 지금 요청 하나가 얼마인지 알아야 하는데 그 값은 세션 밖에서만 보였다.

- `~/.claude/hooks/context-weight.sh` (Stop 훅)가 임계(300K/500K/700K)를 넘을 때
  **한 번씩만** 알린다. 막지 않는다 — 끊을지는 사람이 정한다. 같은 임계로 두 번 말하면
  다음부터 안 읽힌다. 플릿 4대 공유.
- ⚠️ 셸에서 `case "${last:-0}" in` 은 **기본값을 검사에만 쓰고 변수는 빈 채로 둔다.**
  다음 줄의 정수 비교가 깨져 훅이 통째로 조용해진다(테스트가 이걸 잡았다).

### 이 저장소의 CLAUDE.md 자체가 고정 세금이다

이 문서는 **모든 요청에 동행한다.** 한때 46K tok 이었고, 그래서 이 저장소의 세션 시작
컨텍스트가 95~109K 로 다른 저장소(57~70K)보다 무거웠다. 2026-08-24 에 25K 로 줄였다 —
**버린 게 아니라 `docs/notes/` 로 옮기고 규칙만 남겼다**(vnc · render-budget).

**새 사건을 적을 때의 규칙: 규칙과 함정은 여기, 서사는 `docs/notes/`.** 여기 남길 문장의
기준은 "이걸 모르면 되돌릴 수 있는가" 다. 왜 그렇게 됐는지의 이야기는 링크 한 홉 뒤에 둔다.

### 죽은 세션 기록 정리

`POST /api/sessions/prune` — tmux 에 없는 `sessions` 행을 지운다(이 박스는 48행 중 45행이
죽어 있었고, 지우는 코드가 아예 없었다).

- ⚠️ **라우트 등록 순서가 곧 매칭 우선순위다.** `{session_id}` 뒤에 두면 "prune 이라는
  세션" 으로 읽혀 **정리 대신 세션을 만든다.** 반드시 앞에.
- ⚠️ **빈 tmux 목록은 "전부 죽었다" 가 아니라 "판정 불가" 다**(tmux 서버가 멈춘 모습과
  같다). 그 상태에서 지우면 전 행이 날아간다 — 409 로 거절한다.

## Terminal file-path links (P4, from orca)

Clicking `src/components/Button.tsx:12:7` in terminal output opens that file in the editor. Ported from orca's `terminal-file-link-conformance.ts` cases. `utils/terminalFileLinks.js` is pure (17 tests); registration lives in `createXtermInstance` via `registerLinkProvider` (http links stay with `WebLinksAddon`).

- **Spaced paths are deliberately not matched.** xterm's link model is a contiguous character range on one line; deciding which space is inside a path vs. sentence separation needs the hover point (orca had it, our range model does not). Better to catch only the certain cases than to open the wrong file.
- URLs are excluded (scheme-prefixed) so `WebLinksAddon` owns them; bare words without a `dir/` segment are not paths (avoids linking "Button", "config").
- Only **local** panes register the provider — remote panes have a different workspace root, so `onFileLinkClick` is null there and no dead underline appears.
- `resolveWorkspacePath` maps the clicked path to a workspace-relative one: absolute paths must be inside `WORKSPACE_ROOT`, relative paths resolve against the pane cwd, `..` escaping the root → null (ignored). `~/` paths cannot be opened this way → null.
- App↔Terminal use a `window` CustomEvent (`iterm:open-file`) rather than threading a prop 6 levels — same pattern as `iterm:activity` / `iterm:auth-prompt`.
- **Not yet wired: line navigation.** `handleFileOpen(path, hostId)` takes no line arg; the parsed `line`/`column` are passed in the event but dropped. Monaco's `revealLineInCenter` makes this a small follow-up.

## Terminal.jsx — what can and cannot move

Terminal.jsx is dominated by a single ~919-line `useEffect` (`[connectionKey, updateEdgeGutter]`). Not all of it is equal:

- `connect()` and the `socket.onmessage/onclose/onerror` handlers capture **effect-local variables** (`socket`, `cancelled`) and are the home of the hard-to-reproduce reconnect bugs. **Do not move these.** Tests cover state transitions, not timing.
- The **fit/resize cluster** captures only **refs** (`fitAddonRef`, `wsRef`, `lastDimsRef`, …), which never go stale, so it moves out safely — `createFitController.js`. `computeFitResize` is the pure "when do we send a resize" core (send only when WS is open *and* dims changed); the controller owns the listeners and returns a dispose. This is the pattern for thinning Terminal.jsx further: move ref-only clusters, leave closure-capturing ones.

⚠️ Resize/fit is a real-device concern (mobile keyboard, visualViewport). The 67 Terminal tests are the only net; after any change here, confirm on an actual device that resizing the window and opening/closing the editor still refit cleanly.

## 렌더 상한 · 요청 곱셈 — 이 저장소의 성능은 거의 다 "몇 개가 도는가" 다

전문 — 발열 오진 이력, 하트비트 실측, 부팅 버스트, 배지 갱신, 중복 소켓:
**[docs/notes/render-budget.md](docs/notes/render-budget.md)**

- ⚠️ **memo 는 붙였다고 걸리지 않는다 — 그리고 memo 부터 붙이면 아무것도 못 얻는다.**
  터미널 트리는 App → PaneGrid → Pane → TerminalHeader/Terminal 로 내려가고 넷 다
  `memo()` 다. 그런데 memo 는 **얕은 비교**라, prop 하나만 매 렌더 새 참조여도 그 아래
  전체가 다시 렌더된다. **모든 탭의 PaneGrid 가 상시 마운트**되므로 손실은 탭×pane 만큼
  곱해진다.

  격리 인스턴스에서 App 상태를 40회 흔들며 실제로 센 값(2026-08-31):

  | | App | PaneGrid | Pane | Header | Terminal |
  |---|---|---|---|---|---|
  | 원래 | 82 | 82 | 82 | 82 | 82 |
  | memo 사슬만 | 92 | 80 | 80 | 80 | 80 |
  | memo + 훅 2개 고정 | 94 | **0** | **0** | **0** | **0** |

  - **순서가 규칙이다: 위층의 참조를 먼저 고정하고, 그 다음 memo.** 반대로 하면 memo 는
    장식이고(위 표의 가운데 줄), 그 장식 때문에 실제로 탭 종료가 깨진 적이 있다
    (`a86447a` → revert `800ecad`).
  - **깨뜨리는 방식이 두 가지고, 둘째가 훨씬 잘 숨는다.**
    1. 인라인 리터럴 — `ref={(h) => …}`, `paneCwdInfo={{…}}`. 소스 스캔으로 잡힌다.
    2. **이름 있는 참조인데 실은 불안정** — 훅이 매 렌더 새로 만들어 돌려주는 함수
       (`useSettings` 의 `updateSettings`, `useEditorTabs` 의 `handleFileOpen`). 호출부만
       보면 멀쩡해 보여서 스캔이 못 잡는다. **어느 prop 이 바뀌는지는 memo 비교기에
       계측을 넣어 재는 수밖에 없다** — 실제로 그렇게 찾았다.
  - 고치는 도구는 `hooks/useEvent`. `useCallback([])` 은 stale closure 가 되고, deps 를
    달면 다시 새 함수가 된다. useEvent 는 identity 고정 + 호출은 항상 최신.
  - ⚠️ **ref 콜백도 같다** — 매 렌더 새 함수면 React 가 옛 것을 null 로 부르고 새 것을 다시
    부른다. 렌더마다 detach/attach 가 한 번씩 돈다.
  - ⚠️ **pane 처럼 항목별 인자를 잡는 콜백은 통짜 useEvent 로 안 된다.** PaneGrid 의
    `paneHandlers` 처럼 id 별로 캐시한다(안쪽은 useEvent 라 낡지 않는다). 닫힌 pane 의
    항목은 지운다 — 안 지우면 그 Map 이 세션 내내 자란다.
  - 잠그는 테스트 셋. 하나로는 부족하다는 것이 이 사고의 교훈이다:
    - `hooks/hookIdentityStability.test.jsx` — 훅이 돌려주는 참조가 고정인지, 그러면서
      **최신 상태를 보는지**(stale 아닌지). 위 2번을 막는다.
    - `components/panegrid/memoPropStability.test.js` — 사슬 네 구간의 인라인 리터럴.
      1번을 막는다.
    - `components/paneGridClose.test.jsx` — 닫기 콜백을 **실제로 호출**해 자기 pane 의
      id 로 부모를 부르는지.
  - ⚠️ **그래도 구조 검사는 동작을 대신하지 못한다.** 위 테스트와 단위 테스트 1,500여 개가
    전부 통과한 채로 탭 종료가 먹통이 됐다. **성능 변경은 격리 인스턴스**(별도 DB·포트·
    tmux 소켓, `.env` 로 분리)**에 프로덕션 빌드를 올려 브라우저로 직접 눌러 확인한다.**
- ⚠️ **`isActive` 는 "보고 있는 pane" 이 아니다.** 분할 그리드에서는 형제가 전부
  `isActive=true` 이고 `isFocused` 만 1개다. 새 게이트를 달 때 **"분할이면 몇 개가
  실행되는가"** 를 먼저 물어라 — 이 하나로 출력 렌더·하트비트·health 프로브 세 군데가
  동시에 틀려 있었다. `tab.activePaneId` 는 보장되지 않으므로(`|| panes[0]` 폴백)
  정확히 하나여야 하는 일은 `isFocused` 가 아니라 모듈 레벨 리스로 정한다.
- **출력 싱크의 코얼레싱 창이 곧 fps 다**(`createOutputSink.js`, 데스크탑 20fps/12fps,
  모바일 10fps).
  리딩엣지라 조용하다 들어온 첫 바이트는 항상 즉시 그려지고, 창을 늘려도 늘어나는 건
  지속 출력의 병합 폭뿐이다 — **이 숫자는 입력 지연과 무관하다.** 60→30→20 으로 두 번
  내려왔고 아무도 차이를 못 느꼈다. 더 내리면 스크롤이 끊겨 보인다(바닥).
- **모든 탭의 `PaneGrid` 가 상시 마운트된다** → pane 단위 fetch 는 조용히 곱해진다.
  실측에서 `/api/git/status` 하나가 전체 HTTP 의 80% 였다. **캐시가 아니라 타이머를 공유**
  하고(`gitStatusStore`), 안 보이면 구독하지 않는다.
- **배지는 시계가 아니라 사건에 붙인다.** repo 는 시간이 흘러서 바뀌지 않는다 —
  터미널이 뭔가 써야 바뀐다.
- **부팅에서 줄일 것은 총량이 아니라 동시성이다**(티켓 배치 · 핸드셰이크 게이트 3개).
  ⚠️ 게이트가 새 교착이 되면 안 된다 — 슬롯을 못 받아도 2.5s 뒤엔 진행한다.
- ⚠️ **`connect()` 의 await 창에서는 `wsRef` 가 비어 OPEN/CONNECTING 가드가 안 걸린다.**
  중복 소켓이 서로를 죽여 영원히 "다시 연결 중" 이 된다. **await 를 추가하는 변경은 항상
  "그 사이 같은 일을 또 시작할 길이 있나" 를 동반해야 한다.**
- ⚠️ **폰이 붙으면 PC 화면이 짜부라진다** — tmux `window-size latest`. 그래서 모바일은
  아직 보지 않은 pane 에 **아예 붙지 않는다**(`skipInitialConnect`).

## Xvnc 원격 데스크톱 (2026-08)

호스트 카드 → Remote Desktop. **`Xvnc : GUI = tmux : 셸`** — 데스크탑이 호스트의 Xvnc
안에서 돌고 뷰어만 붙었다 떨어진다. 전송은 **SSH direct-tcpip** 라 호스트에 새 인바운드
포트를 열지 않는다. 이게 이 기능의 보안 경계다.
전문 — flavor 별 함정, 3D 가속, 모바일 터치패드, 검증 방법: **[docs/notes/vnc.md](docs/notes/vnc.md)**

| 모듈 | 담당 |
|---|---|
| `backend/vnc_discovery.py` · `routes/vnc.py` · `routes/vnc_ws.py` | 탐색 · 세션 · 바이트 펌프 |
| `frontend/src/components/vnc/` · `utils/vncResize.js` | noVNC(lazy chunk) · 리사이즈 판정 |

되돌리면 즉시 깨지는 것들:

- **`-localhost` 는 고정 문자열이다.** 빼면 VNC 가 인터넷에 그대로 노출된다.
  `ss` 로 `127.0.0.1:5901` 인지 확인할 것(`0.0.0.0` 이면 사고).
- **VNC 비밀번호가 막는 것은 그 호스트에 이미 셸 계정이 있는 사람뿐이다.** 실제로 조여야
  할 곳은 앱의 현관이다 — 앱이 뚫리면 VNC 도 같이 뚫린다.
- **WS 서브프로토콜(`binary`)을 골라줘야 한다.** 안 고르면 브라우저가 연결을 실패
  처리하는데 서버 로그에는 `connection open / closed` 로만 보인다.
- **VNC WS 로 제어 메시지(JSON)를 보내지 마라.** RFB 는 순수 바이너리다.
- **`ssh_pool` 을 쓰지 마라** — janitor 가 idle 로 보고 5분 뒤 끊는다. 전용 conn.
- ⚠️ **작은 pane 은 데스크탑 크기를 정하지 않는다**(`shouldFollowPaneSize`). 폰을 가로로
  돌리면 844px 라 "폰 아님" 이 되던 판정 때문에 데스크탑이 폰 크기로 굳은 적이 있다.
  **한 번 줄어든 세션은 클라이언트가 못 되돌린다.**
- **확대는 컨테이너 상자를 키워서** 한다. CSS transform 은 좌표가 배율만큼 어긋난다.
- ⚠️ **RFB 는 몰아친다 — 터미널용 타임아웃을 가져다 쓰면 안 된다.** 해상도가 바뀌면 전체
  프레임버퍼가 한 번에 오는데, send 상한이 5초(터미널 pump 에서 복사한 값)라 공유 터널에서
  멀쩡한 연결을 스스로 끊었다("해상도만 바꾸면 끊긴다"). 상한은 처리량이 아니라 **죽음**을
  재는 값이다(`VNC_SEND_TIMEOUT_SEC`, 60s).
- **화질은 사람이 고르는 값이 아니다 — 링크가 정한다.** 기본은 `auto`
  (`utils/vncAdaptiveQuality.js`): 버스트 구간의 실측 처리량으로 light↔balanced↔sharp 를
  오간다. **꼭대기에서 시작해 내릴 때는 한 번에, 올릴 때는 3회 동의+15초 쿨다운** —
  대칭으로 만들면 경계에서 진동하고 그게 가장 나쁘다. 사람이 프리셋을 고르면 그게 이기고
  적응은 멈춘다.
- ⚠️ **`qualityLevel` 은 선형 눈금이 아니다.** 서버가 실제 JPEG 품질로 옮긴다
  (TurboVNC: 3→42, 6→79, 8→92, 9→100). 기본 6 은 글자를 뭉갰다.
- ⚠️ **버스트 간격은 넉넉해야 한다 — 느린 링크일수록 메시지 간격이 벌어진다**(64KB 씩
  보내므로 1Mbps 면 0.5초). 짧게 잡으면 정작 재야 할 느린 링크만 영영 측정되지 않는다.

## LLM 사용량 (2026-08-06)

홈 대시보드의 토큰·비용 구획. **에이전트가 남긴 로그를 우리가 직접 읽는다** —
LLM API 는 여전히 아무 데서도 부르지 않는다(아키텍처 규칙 그대로).

**상주하는 것이 없다.** 호스트마다 컨테이너를 띄우는 대신 수집기를 그때그때 SSH stdin
으로 밀어 원격에서 한 번 실행한다. 설치 0, 포트 0, 이미지 갱신 0, 버전 드리프트 0
(스크립트가 항상 이 백엔드에서 나가므로 원격이 낡을 수 없다).

```
로컬  llm_usage.collect.collect(days)            # 그냥 import
원격  run_remote_cmd(host, "python3 - 30", stdin_data=collect.py 전문)
```

| 모듈 | 담당 |
|---|---|
| `llm_usage/collect.py` | 로그 → 토큰. **stdlib only 단일 파일**(stdin 으로 통째로 나간다) |
| `llm_usage/runner.py` | 로컬/원격 실행 + 마커 기반 stdout 파싱 |
| `llm_usage/pricing.py` | 모델 → 단가. **비용을 곱하는 곳은 여기 하나뿐** |
| `llm_usage/aggregate.py` | 행 → 그룹·비용·세션 목록. 순수 함수 |
| `llm_usage/service.py` | 수집 + 캐시(성공 24h / 실패 3h) + 스위치 |

### 규칙과 함정

- **수집기는 추출만 한다.** 단가는 백엔드가 붙인다 — 표가 원격 스크립트에 있으면
  호스트마다 다른 표로 계산된 값이 섞여 들어온다.
- **claude**: 같은 응답이 resume/fork 로 여러 파일에 실린다 → `(message.id, requestId)`
  전역 dedup(ccusage 의 규칙만 가져왔다). 제목은 `ai-title` 줄에 그대로 있다.
- **codex**: `token_count` 는 **누적값**이다. 그냥 더하면 세션 길이의 제곱으로 부푼다 —
  직전 누적과의 델타만 얹는다. `input_tokens` 는 캐시분을 포함하므로 빼준다.
- **opencode**: `session` 테이블에 비용·토큰·제목이 이미 있다. `model` 칸이 JSON 이라
  그대로 두면 같은 모델이 여러 줄로 갈라진다. **비용은 그쪽 값이 우리 표를 이긴다.**
- **세션 목록은 잘라 보내도 개수는 자르지 않는다**(`session_count`). 화면의 "세션 수" 가
  전송 상한에 걸려 조용히 작아지면 그건 틀린 숫자다.
- 표에 없는 모델은 **0 이 아니라 "모름"** 이다(`rate_for` → None). 0 으로 채우면 "안 썼다"
  와 구별되지 않는다.
- 정액제면 이 비용은 청구액이 아니라 **정가 환산**이다 — 화면에도 그렇게 적는다.
- ccusage 를 쓰지 않은 이유: Claude Code 전용(codex/opencode 누락), 호스트마다 node 필요,
  `npx` 는 실행마다 네트워크 — "호스트마다 설치·갱신" 문제가 도커에서 npm 으로 바뀔 뿐이다.

### 옵트인

설정의 스위치 하나(`LLM_USAGE_ENABLED` env 가 이기고, 없으면 DB). **꺼져 있으면 로그
파일도 안 읽고 SSH 도 안 건다.** 폴러가 없어 대시보드를 열 때만 움직이고, 새로고침을
눌러야 캐시를 무시하고 다시 훑는다.

### 호스트를 지워도 사용량은 남는다 — 은퇴 후 보관 (2026-08-10)

호스트 삭제가 곧 통계 삭제면 지난 비용이 되돌릴 수 없게 증발한다. 반대로 영영 남기면
대시보드에 없는 호스트가 계속 뜬다(실제로 그렇게 쌓였다). 그 사이를 이렇게 나눈다:

- `DELETE /api/hosts/{id}` 는 `llm_usage_source.retired_at` **도장만 찍는다.** 데이터는 그대로.
- 화면에는 "삭제된 호스트 · N일 후 정리" 로 계속 보이고, 기다리기 싫으면 즉시 삭제 버튼.
- **폴러는 없다.** 대시보드를 열 때 만료분만 한 번 훑어 지운다(이 모듈의 "상주하는 것이 없다").
- **수집에 성공하면 은퇴가 풀린다.** 살아 돌아온 소스에 도장이 남아 있으면 조용히 지워진다.
- 은퇴는 **멱등**이다. 두 번 지워도 시계가 다시 돌지 않는다(보관 기간이 무한정 밀린다).
- purge 는 `llm_usage_daily`·`llm_usage_session`·`usage_sessions` 를 **한 트랜잭션**에서 지운다.
  한 표에만 남으면 유령보다 헷갈린다.

⚠️ **보관 기간은 화면이 보여줄 수 있는 가장 긴 창보다 짧으면 안 된다.** 30일이던 시절엔
90일·전체 범위를 열어도 지워진 호스트 몫이 이미 없어서 **합계가 말없이 줄었다.** 지금은
`_RETENTION_FLOOR_DAYS = max(ALLOWED_DAYS)` 로 하한을 코드가 강제한다(기본 365일,
`LLM_USAGE_RETENTION_DAYS` 로 조정하되 하한 아래로는 안 내려간다). 범위를 추가하면 하한도
따라 올라간다 — 상수 둘이 각자 놀지 않게.

⚠️ **삭제 API 는 은퇴한 소스만 받는다.** 예전 검사는 "등록된 호스트면 거절" 이었는데
`local`(이 서버) 은 hosts 테이블에 없어서 그대로 통과했다 — URL 하나로 이 서버의 전 기록이
지워졌다(적대적 리뷰 중 실제로 밟았다). 살아 있는 소스를 지워봐야 다음 수집이 다시 채우니,
"은퇴한 것만" 이 이 버튼의 의미이자 안전장치다.

## 이북(전자잉크) 모드 — 스위치 하나, 세 겹 (2026-08-28)

전자잉크는 화면을 다시 칠하지 않고 **다시 쓴다.** 갱신 한 번이 100~300ms 에 잔상을
남기므로, 이 모드가 끄는 것은 장식이 아니라 **갱신 횟수**다. 켜는 곳은 둘 —
로그인 화면(즉시)과 설정 → 외양 맨 위(저장 버튼을 거친다).

**무엇을 덮는지는 `utils/einkMode.js` 한 곳이 정한다.** 세 겹:

| 겹 | 어디 |
|---|---|
| CSS | `styles/einkCss.js` — `html[data-eink="1"]` 아래 전환·애니·blur·그림자를 끈다 |
| 설정 | `EINK_SETTINGS_OVERRIDE` — smoothScroll·predictiveEcho·useWebgl off, 대비 original |
| 테마 | 흑백 `eink` 테마로 강제. pane 별 `themeOverride` 도 진다 |

- ⚠️ **사용자 설정을 덮어쓰지 않는다.** `applyEinkSettings` 는 *사본*만 낸다 — 그래서
  끄면 원래 테마·스크롤 값이 그대로 돌아오고, 설정 모달도 계속 진짜 값을 보여준다.
- ⚠️ **플래그는 React 마운트 전에 읽는다**(`main.jsx` → `readStoredEinkMode`). 첫 렌더
  뒤에 붙이면 이 모드가 없애려던 애니메이션 첫 페인트를 이미 한 번 치른 뒤다.
- **CSS 가 전부 `!important` 인 이유**: 유리·전환·그림자가 대부분 **인라인 스타일**이라
  (`glass.js`·`dashboardCard.js` 가 style 객체를 낸다) 특이도로는 못 이긴다.
- ⚠️ **blur 를 끄면 반투명은 그냥 "뒤가 비침" 이다** — 메뉴 뒤로 터미널 글자가 비쳐
  못 읽는다. 그래서 중립 면의 채움·테두리 비율이 var 를 지난다: **`var(--glass-fill, 34%)`**.
  이름은 **둘뿐이고**(`--glass-fill` · `--glass-line`) **각 자리가 자기 기본값을 fallback
  으로** 들고 있다 — 그래서 `:root` 기본값이 필요 없고, 이북 모드는 스위치 하나로 전부를
  불투명하게 만든다.
  - ⚠️ **액센트·위험색 틴트는 대상이 아니다.** 그건 이미 불투명한 면 *위에* 얹는 색이라
    100% 로 만들면 글자를 덮는 색 블록이 된다. var 를 지나는 것은 **중립 면**뿐이다
    (surface/base/mantle/crust).
  - `styles/glassFill.test.js` 가 소스를 훑어 리터럴 퍼센트를 막는다. 안 막으면 그 면만
    투명하게 남는데, **전자잉크 기기로 그 화면을 열어보기 전엔 아무도 모른다.**
- **가장 큰 절감은 코얼레싱 창이다** — `COALESCE_EINK_MS`(300ms, ~3fps). 30fps 로 밀어야
  패널이 못 따라와 잔상만 쌓인다. **리딩엣지는 유지**하므로 키 입력 에코는 여전히 즉시다.
- 커서 깜빡임은 `cursorBlink:false` 로 끈다 — 아무것도 안 하는 동안 초당 1~2회 전체
  갱신을 부르는, 이 앱에서 가장 비싼 장식이다.
- 누른 표시는 **남긴다**(움직이지 않는 방식으로 — inset outline). 전역 `:active` 의
  scale/brightness 는 합성에서 공짜지만 종이에서는 갱신 한 번이다.
- **모서리는 전부 직각**(`border-radius: 0`). 둥근 모서리는 안티에일리어싱된 곡선이고,
  회색을 디더링으로 그리는 패널에서는 그게 얼룩진 가장자리가 된다. 예외를 두지 않는다 —
  각진 상자들 사이에 둥근 것 몇 개가 남으면 스타일이 아니라 **렌더링 고장으로 읽힌다.**
- **주기 작업은 `einkPollMs()` 를 지난다**(`EINK_POLL_FACTOR = 4`). 폴 하나가 요청 하나가
  아니라 **React 상태 쓰기 하나**이고, 종이에서 그건 부르지 않은 화면 갱신이다. 지금
  걸린 곳: git status 스토어 · fleet · 시스템 통계 · 에디터 외부변경 감시.
  - ⚠️ **busy 틱(150ms)에는 걸지 않는다** — 한 번 걸었다가 되돌렸다. 그 틱은 `sameSet`
    으로 이전 값과 같으면 `prev` 를 그대로 돌려주므로 React 가 bail out 한다. 즉 초당
    6.7회는 *계산*이지 리렌더가 아니고, 늘려봐야 busy 점이 늦게 뜨는 손해만 남는다.
    **"자주 도는 타이머" 를 곧 "자주 그린다" 로 읽지 마라.**
  - ⚠️ **하트비트·워치독·재접속 사다리에는 절대 걸지 마라.** 그 값들은 처리량이 아니라
    **죽음**을 재는 값이라, 늘리면 끊긴 소켓이 1분의 침묵이 된다(위 재접속 절들 참고).
  - 모듈 레벨 타이머는 설정이 스코프에 없다 → `isEinkActive()` 가 `<html>` 에서 직접
    읽는다. prop 을 여섯 단계 내리는 대신. 대신 **이미 돌고 있는 타이머는 다시 안 잰다**
    (구독이 바뀔 때 반영된다).

⚠️ **`themeUI.js` 의 `mix()` 는 6자리 hex 만 받는다.** `parseInt('fff', 16)` 은 흰색이
아니라 `0x000fff`(파랑)다 — 라이트 테마의 muted/faint 가 회색 대신 남색으로 나오던 원인이고,
예외를 안 던지므로 **화면을 보기 전엔 알 수 없다.** `expand()` 가 막고
`styles/themeUI.test.js` 가 "검정·흰색에서 뽑은 톤은 무채색" 을 잠근다.

## 메뉴·패널은 불투명, 모달과 대시보드 카드만 유리다 (2026-11-19)

같은 날 두 번 바뀌었다. 처음엔 모달까지 전부 불투명으로 걷었는데 "탭 닫기가 왜 글래스모피즘이
아니냐" 로 되돌아왔다. 글자가 비친 원인은 유리가 아니라 **약한 blur** 였다. 그래서 모달(GlassModal,
탭 닫기 확인 포함)은 자기 변수 `--modal-fill`(72%) · `--modal-line` · `--modal-section-fill` ·
`--modal-blur`(28px, 모바일 16px) · `--modal-scrim-blur` 로 **강한 frosted glass** 를 쓴다. 뒤의
글자가 색으로 뭉개질 만큼 흐리게 하는 것이 조건이다 — blur 를 줄이면 다시 "고장" 으로 읽힌다.
이북 모드는 이 변수들도 100%/0 으로 뒤집는다(`einkCss.js`).

### 그 아래(메뉴·패널) 규칙

확인 창 뒤로 터미널 글자가 비치는 것이 "고장난 느낌" 으로 읽혔다. 그래서 이북 모드가 쓰던
스위치를 기본값으로 올렸다: `main.jsx` 의 `:root` 가 `--glass-fill: 100%` · `--glass-line: 100%`
· `--glass-blur-{menu,panel,overlay}: 0` 이다. **대시보드 카드만** 자기 변수(`--card-fill`,
`--glass-blur-card`)로 유리를 유지한다(아래 절).

- ⚠️ **새 면에 `blur(8px)` 같은 리터럴이나 `NN%, transparent` 를 박지 마라.** 이번에 그런
  자리가 45곳 있었다. 중립 면은 `var(--glass-fill, NN%)` 를 지난다 — `glassFill.test.js` 가
  `var(--ui-surface0, …) NN%` 꼴까지 잡는다(콤마가 들어 있어 예전 패턴이 놓쳤다).
- **버튼 높이는 하나다**(`Button` 의 `BUTTON_HEIGHT_PX` = 30, 아이콘 버튼도 30). small/large 는
  없앴다. 일부러 촘촘한 크롬(상단 탭 바·하단 퀵바·에디터 액션바)만 자기 컨트롤을 그린다.
  닫기 버튼도 `Button variant="ghost" size="icon"` 이다.

## 대시보드 표면 — 주사선과 유리는 한 세트 (2026-08-06)

홈 캔버스에 주사선(`styles/textures.js` `canvasTexture`)을 깔고 그 위에 유리 카드
(`styles/dashboardCard.js`)를 얹는다. **하나만 떼면 둘 다 의미를 잃는다** — 평평한 배경
위의 유리는 뭉갤 것이 없어 "그냥 투명" 해 보이고(한 번 되돌린 적 있다), 유리 없는 주사선은
그냥 배경 무늬다.

- 주사선 잉크는 **테마 글자색**(`var(--ui-text)`)이다. 검정은 어두운 테마에서 배경과 3 RGB
  차이라 안 보이고 밝은 테마에선 지저분하다. 글자색이면 다크=밝은 선, 라이트=어두운 선.
- `texture: 'flat'` 테마(e-ink)에는 깔지 않는다 — 질감의 **부재**가 그 테마의 정체성이다.
- 카드 그림자·하이라이트에 흰검을 박지 않는다. crust/text 에서 뽑아야 라이트 테마에서도
  성립한다. blur 는 `--glass-blur-card`(모바일에서 작게 override — backdrop-filter 는 비싸다).
- 카드 면의 정의는 `dashboardCard.js` **하나뿐**이다. 타일·막대·차트가 각자 그리면 농도가
  어긋난다.

⚠️ **`space`·`radius` 에 없는 키는 그 선언을 통째로 죽인다.** 템플릿 문자열이
`undefined 16px` 가 되면 CSS 파서가 그 속성을 버린다 — 에러도 경고도 없다. 실제로
`space['2.5']` 가 스케일에 없어서 **로그인 화면의 패스키 버튼·링크 버튼과
`PaneErrorBoundary` 가 패딩 0 으로** 렌더되고 있었다(2026-08-30 발견, 키를 추가해 고침).
`styles/tokens.fontSize.test.js` 가 이제 세 스케일(fontSize·space·radius)을 다 훑는다.

**`tokens.fontSize` 에 없는 키를 쓰면 글씨가 커진다.** `fontSize['10.5']` 같은 키는
undefined 를 내고, undefined 인 fontSize 는 무시되어 **상속 크기(글로벌 CSS 가 없으므로
브라우저 기본 16px)** 로 렌더된다 — 작게 하려던 보조 라벨이 화면에서 가장 큰 글씨가 되는데
에러는 어디에도 안 난다. `styles/tokens.fontSize.test.js` 가 소스를 스캔해 막는다.

**한 동작은 한 자리에만 둔다.** 탭바 레일과 설정 메뉴에 같은 항목(패널 균등 분할)이 둘 다
있으면 어느 쪽이 진짜인지 매번 고민하게 되고, 자주 안 쓰는 동작이 레일 폭을 상시로 먹는다.

## Frontend derivation utils

Pure derivations that used to live inline in `App.jsx` are extracted to `utils/` with their own tests, because **App.jsx has no render test** — logic left inside it is untested. `tabsWithMeta` (per-tab name/icon/color/persistence, following the active pane's identity) is now `tabModel.deriveTabMeta`; extension→Monaco language is `fileTypes.monacoLanguageForFile`. When thinning App, move the pure part out and test it there rather than trusting the whole component to be exercised.

## Architecture rules (do not break)

- **No LLM API calls from the backend.** The backend routes terminal stdin/stdout only. Vendor-neutral.
  The one exception is Terminator's help chat (`routes/terminator.py`), kept narrow on purpose; see its section.
- **Agent features are opt-in.** Default UX is a generic terminal; agent layer sits on top.
- Backend talks to xterm.js frontend via WebSocket (`ws_bridge.py`).
- tmux sessions survive backend restarts (`KillMode=process` in the service unit).

## Settings persistence

User settings flow: `updateSetting()` → localStorage immediately → debounced PUT `/api/user/settings` (600 ms) → server (SQLite). On auth, GET `/api/user/settings` merges server values over localStorage cache.

Terminal picks up changed settings (theme/fontSize/fontFamily/smoothScroll) immediately via `useEffect` in `Terminal.jsx` without restart.

## Full ops guide

`deploy/README.md` — backup, JWT rotation, vault key, 2FA, troubleshooting.
