import TerminalNamedLinksAddon from './TerminalNamedLinksAddon';
import { normalizeWebUri, wrappedWebLinks } from '../../utils/terminalLinkAt';
import { Terminal } from '@xterm/xterm';
import registerOsc52 from './osc52Clipboard';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { findFileLinks, fileLinkFromUri, offsetToCell, readLogicalLine } from '../../utils/terminalFileLinks';
import { findUrlLinks, readRow } from '../../utils/terminalUrlLinks';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { ImageAddon } from '@xterm/addon-image';
import { normalizeTerminalFontFamily } from '../../utils/terminalFonts';
import { measureTerminalFit } from '../../utils/terminalFit';
import { PredictiveEcho } from '../../utils/predictiveEcho';
import { reportTerminalTitle } from '../../utils/agentStatusStore';
import { WASM_ALLOWED } from './terminalConstants';

// 글자 대비 설정 → xterm minimumContrastRatio.
// high=또렷(저대비 색 자동 보정, 가독성 최대) / original=테마 팔레트 그대로(1=보정 없음).
const CONTRAST_RATIOS = { high: 7, balanced: 4.5, original: 1 };
export const resolveContrast = (mode) => CONTRAST_RATIOS[mode] ?? 7;

const SCROLLBACK_LINES = 3000;
const SMOOTH_SCROLL_MS = 100;

// Same behaviour as WebLinksAddon's default handler: new tab, no opener.
const openUrl = (url) => {
  const win = window.open();
  if (!win) return;
  try { win.opener = null; } catch { /* cross-origin opener assignment can throw */ }
  win.location.href = url;
};

/**
 * xterm 인스턴스 + 애드온 한 벌을 만들어 컨테이너에 붙인다.
 * 여기서는 *만들기만* 한다 — 이벤트 배선과 WS 연결은 호출부가 한다.
 *
 * @returns {{ term, fitAddon, searchAddon, predictiveEcho }}
 */
const createXtermInstance = ({ container, settings, theme, paneId, sessionId, onEdgeGutter, onFileLinkClick = null }) => {
  const term = new Terminal({
    theme,
    linkHandler: {
      allowNonHttpProtocols: Boolean(onFileLinkClick),
      activate: (_event, uri) => {
        const file = fileLinkFromUri(uri);
        if (file && onFileLinkClick) {
          onFileLinkClick(file);
        } else if (normalizeWebUri(uri)) {
          window.open(normalizeWebUri(uri), '_blank', 'noopener,noreferrer');
        }
      },
    },
    fontFamily: normalizeTerminalFontFamily(settings.fontFamily),
    fontSize: settings.fontSize,
    lineHeight: 1.2,
    letterSpacing: 0,
    /* A blinking cursor asks the screen to redraw once or twice a second while nothing
       at all is happening. On a normal panel that is free; on e-ink it is the single
       most expensive decoration in the app, so the mode turns it into a solid block. */
    cursorBlink: settings.einkMode !== true,
    cursorStyle: 'block',
    cursorInactiveStyle: 'outline',
    scrollback: SCROLLBACK_LINES,
    tabStopWidth: 4,
    minimumContrastRatio: resolveContrast(settings.terminalContrast),
    allowProposedApi: true,
    convertEol: false,
    bracketedPasteMode: true,
    windowsMode: false,
    smoothScrollDuration: settings.smoothScroll ? SMOOTH_SCROLL_MS : 0,
    macOptionIsMeta: true,
    macOptionClickForcesSelection: true,
    altClickMovesCursor: true,
    drawBoldTextInBrightColors: true,
  });

  // 터미널 안의 선택을 브라우저 클립보드로 (tmux `set-clipboard on` → OSC 52).
  const disposeOsc52 = registerOsc52(term);

  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);

  /* FitAddon 이 스크롤바 폭만큼 cols 를 적게 잡아 우측에 빈틈이 생긴다(우린 스크롤바를 CSS 로
     지웠으므로 공제가 틀렸다). proposeDimensions/fit 을 덮어써 공제를 건너뛰고, 대신 분수 셀
     잔여(remainder)를 밖으로 알려 테마색 가장자리로 마감하게 한다. */
  const origPropose = fitAddon.proposeDimensions.bind(fitAddon);
  fitAddon.proposeDimensions = function proposeDimensions() {
    const metrics = measureTerminalFit(this._terminal, null);
    if (!metrics) return origPropose();
    onEdgeGutter?.(metrics);
    return { cols: metrics.cols, rows: metrics.rows };
  };

  const origFit = fitAddon.fit.bind(fitAddon);
  fitAddon.fit = function fit() {
    if (container) {
      container.style.width = '100%';
      container.style.height = '100%';
    }
    origFit();
    onEdgeGutter?.(measureTerminalFit(this._terminal, null));
  };

  term.loadAddon(new TerminalNamedLinksAddon({ onFileLinkClick }));
  term.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      callback(wrappedWebLinks(term.buffer.active, bufferLineNumber - 1).map(link => ({
        ...link,
        activate() { window.open(link.text, '_blank', 'noopener,noreferrer'); },
      })));
    },
  });
  /* Replaces WebLinksAddon, which only joins rows xterm flagged as wrapped. Under tmux and
     agent TUIs a long URL arrives as separate rows, so clicking opened half an address. */
  term.registerLinkProvider?.({
    provideLinks(bufferLineNumber, callback) {
      const buffer = term.buffer.active;
      const target = bufferLineNumber - 1;
      const links = findUrlLinks((i) => readRow(buffer, i, term.cols), target, term.cols);
      if (!links.length) { callback(undefined); return; }
      // One link per row segment: hovering underlines that piece, any piece opens the whole URL.
      callback(links.flatMap((link) => link.segments
        .filter((seg) => seg.row === target)
        .map((seg) => ({
          range: { start: { x: seg.startX + 1, y: seg.row + 1 }, end: { x: seg.endX + 1, y: seg.row + 1 } },
          text: link.url,
          activate() { openUrl(link.url); },
        }))));
    },
  });

  // 터미널 출력의 파일 경로를 클릭 → 에디터로. http 링크는 위 WebLinksAddon 이 맡고,
  // 이건 `src/x.ts:12:7` 같은 파일 경로만 잡는다(utils/terminalFileLinks.js).
  // onFileLinkClick 이 없으면(원격 pane 등) 등록하지 않아 죽은 밑줄이 생기지 않는다.
  if (onFileLinkClick && term.registerLinkProvider) {
    term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        /* 접힌 줄을 통째로 되살려서 찾는다. 행 하나만 보면 긴 경로가 중간에서 잘린
           조각이 매치돼, 있지도 않은 경로로 빈 편집기 탭이 열린다(실제 증상). */
        const { text, startRow } = readLogicalLine(term.buffer.active, bufferLineNumber, term.cols);
        if (!text) { callback(undefined); return; }
        const found = findFileLinks(text);
        if (!found.length) { callback(undefined); return; }
        callback(found.map((fl) => ({
          // xterm range 는 1-based, end.x 는 포함 경계(inclusive) 라 +1 안 한다.
          // 접힌 링크는 start.y != end.y 가 되고 xterm 이 알아서 두 줄에 걸쳐 긋는다.
          range: {
            start: offsetToCell(fl.start, startRow, term.cols),
            end: offsetToCell(fl.end - 1, startRow, term.cols),
          },
          text: fl.path,
          activate() { onFileLinkClick(fl); },
        })));
      },
    });
  }

  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';

  let loadedSearch = null;
  const getSearch = () => {
    if (!loadedSearch) {
      loadedSearch = new SearchAddon();
      term.loadAddon(loadedSearch);
    }
    return loadedSearch;
  };
  const searchAddon = {
    findNext: (...args) => getSearch().findNext(...args),
    findPrevious: (...args) => getSearch().findPrevious(...args),
    clearDecorations: () => loadedSearch?.clearDecorations(),
  };

  // ImageAddon 은 SIXEL 디코딩에 WebAssembly 를 쓴다 — WASM 이 CSP 로 막혀 있으면
  // 로드하지 않는다(막힌 채 로드하면 CompileError 가 폭주한다).
  if (WASM_ALLOWED) {
    try {
      term.loadAddon(new ImageAddon());
    } catch { /* 이미지 애드온 실패는 치명적이지 않다 — 텍스트 터미널은 정상 동작 */ }
  }

  // BEL(\x07) — 탭이 백그라운드일 때만 브라우저 알림(설정으로 켜야 동작).
  term.onBell(() => {
    if (!settings.bellNotifications) return;
    if (!document.hidden) return;
    if (Notification.permission !== 'granted') return;
    new Notification('Terminal bell', {
      body: paneId ? `Pane ${paneId.slice(0, 6)}` : 'Terminal',
      icon: '/favicon.svg',
      tag: `bell-${paneId || sessionId}`,
      silent: false,
    });
  });

  // 에이전트 상태 — tmux 가 `set-titles on` 으로 pane 타이틀을 OSC 0 으로 흘려준다.
  // 별도 파싱 없이 여기서 받는다. 원격 호스트 pane 도 같은 경로로 온다(백엔드 tmux
  // 폴링은 로컬 세션만 볼 수 있어서, 원격 감지는 전적으로 이 경로에 의존한다).
  term.onTitleChange((title) => {
    reportTerminalTitle(sessionId, title);
  });

  term.open(container);

  // xterm v6 의 FitAddon 은 core.viewport.scrollBarWidth 대신 상수(14)를 쓴다. 위의
  // proposeDimensions 패치로 이미 우회했지만, 내부에서 참조할 여지가 있어 0 으로 고정해 둔다.
  try {
    const core = term._core;
    if (core?.viewport) {
      Object.defineProperty(core.viewport, 'scrollBarWidth', {
        configurable: true,
        get: () => 0,
        set: () => {},
      });
    }
  } catch { /* 내부 구조가 바뀌었어도 치명적이지 않다 */ }

  // 예측 입력(로컬 에코) — term.open 후 .xterm-screen 이 생겨야 붙일 수 있다.
  let predictiveEcho = null;
  try {
    predictiveEcho = new PredictiveEcho(term);
    predictiveEcho.setGhostColor(`color-mix(in srgb, ${theme.foreground || '#cdd6f4'} 55%, transparent)`);
    predictiveEcho.setEnabled(settings?.predictiveEcho !== false);
  } catch { /* 부착 실패해도 터미널 자체는 정상 동작 */ }

  /* ⚠️ OSC 52 핸들러는 term 과 함께 사라지지만, 명시적으로 거둘 길을 함께 돌려준다 —
     term.dispose() 를 안 부르고 버리는 경로가 생기면 파서에 핸들러가 남는다. */
  return { term, fitAddon, searchAddon, predictiveEcho, disposeOsc52 };
};

export default createXtermInstance;
