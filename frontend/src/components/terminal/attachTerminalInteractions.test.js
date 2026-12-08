import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./terminalHelpers', async (importOriginal) => ({
  ...(await importOriginal()),
  copyTextToClipboard: vi.fn(async () => true),
  uploadImageAndGetPath: vi.fn(async () => ({ path: '/ws/.pasted/a.webp' })),
  // pasteWhenConnected 는 **진짜를 쓴다** — 업로드 성공과 삽입 성공이 다른 사건이라는
  // 것이 이 파일이 지켜야 할 계약이고, 목으로 덮으면 그 계약이 사라진다.
}));

vi.mock('../../utils/terminalLinkAt', async (importOriginal) => {
  const links = await importOriginal();
  return { ...links, getLinkAtClient: vi.fn(links.getLinkAtClient) };
});

import attachTerminalInteractions, { isImeModeKey } from './attachTerminalInteractions';
import { getLinkAtClient } from '../../utils/terminalLinkAt';
import { copyTextToClipboard, uploadImageAndGetPath } from './terminalHelpers';

/* 휠/터치 라우팅은 실기기 회귀가 가장 잦은 곳이다(마우스로는 재현이 안 된다).
   xterm 없이 순수 모듈로 검증한다 — 셀 10x20px, 80칸 x 20줄 화면. */

const OPEN = 1;

const makeTerm = (over = {}) => {
  // 진짜 DOM 이어야 한다 — 자연 마우스 선택이 screen.contains(e.target) 를 부른다.
  const screenEl = document.createElement('div');
  screenEl.className = 'xterm-screen';
  screenEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 400 });
  const termEl = document.createElement('div');
  termEl.appendChild(screenEl);
  const term = {
    screenEl,
    cols: 80,
    rows: 20,
    buffer: { active: { type: 'normal', viewportY: 0 } },
    modes: { mouseTrackingMode: 'none' },
    element: termEl,
    _core: { _renderService: { dimensions: { css: { cell: { width: 10, height: 20 } } } } },
    handlers: {},
    hasSelection: vi.fn(() => false),
    getSelection: vi.fn(() => ''),
    clearSelection: vi.fn(),
    scrollLines: vi.fn(),
    select: vi.fn(),
    paste: vi.fn(),
    focus: vi.fn(),
    attachCustomWheelEventHandler: vi.fn(function (h) { this.handlers.wheel = h; }),
    attachCustomKeyEventHandler: vi.fn(function (h) { this.handlers.key = h; }),
    onSelectionChange: vi.fn(function (h) { this.handlers.selection = h; }),
    ...over,
  };
  return term;
};

// jsdom 의 TouchEvent 는 touches 를 생성자로 못 넣는다 — Event 에 직접 얹는다.
const touchEvent = (type, x, y, count = 1) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  e.touches = Array.from({ length: count }, () => ({ clientX: x, clientY: y }));
  return e;
};

const keyEvent = (over = {}) => ({
  type: 'keydown',
  key: 'a',
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  preventDefault: vi.fn(),
  ...over,
});

describe('attachTerminalInteractions', () => {
  let term;
  let container;
  let overlay;
  let input;
  let socket;
  let setContextMenu;
  let setCopyFlash;
  let setImagePasteState;
  let handle;

  const mount = (opts = {}) => {
    handle = attachTerminalInteractions({
      term,
      container,
      overlay,
      input,
      getSocket: () => socket,
      isMobile: () => false,
      sessionId: 's1',
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      setContextMenu,
      setCopyFlash,
      setImagePasteState,
      ...opts,
    });
    return handle;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    term = makeTerm();
    container = document.createElement('div');
    overlay = document.createElement('div');
    document.body.append(container, overlay);
    input = { push: vi.fn() };
    socket = { readyState: OPEN };
    setContextMenu = vi.fn();
    setCopyFlash = vi.fn();
    setImagePasteState = vi.fn();
  });

  afterEach(() => {
    handle?.detach();
    container.remove();
    overlay.remove();
  });

  describe('휠 스크롤 라우팅', () => {
    it('view mode taps never focus and scrolling uses history without sending mouse input', () => {
      const scrollReadOnly = vi.fn();
      term.buffer.active.type = 'alternate';
      mount({ isMobile: () => true, isReadOnly: () => true, scrollReadOnly });
      overlay.dispatchEvent(touchEvent('touchstart', 20, 200));
      overlay.dispatchEvent(touchEvent('touchend', 20, 200));
      expect(term.focus).not.toHaveBeenCalled();
      overlay.dispatchEvent(touchEvent('touchstart', 20, 200));
      overlay.dispatchEvent(touchEvent('touchmove', 20, 100));
      overlay.dispatchEvent(touchEvent('touchend', 20, 100));
      expect(scrollReadOnly).toHaveBeenCalled();
      expect(input.push).not.toHaveBeenCalled();
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      paste.clipboardData = { items: [], getData: () => 'unwanted command' };
      container.dispatchEvent(paste);
      expect(paste.defaultPrevented).toBe(true);
      expect(term.paste).not.toHaveBeenCalled();
    });

    it('cancelled and multi-touch gestures do not open the keyboard or a long-press menu', () => {
      vi.useFakeTimers();
      try {
        mount({ isMobile: () => true });
        overlay.dispatchEvent(touchEvent('touchstart', 20, 200));
        overlay.dispatchEvent(touchEvent('touchcancel', 20, 200));
        vi.advanceTimersByTime(600);
        overlay.dispatchEvent(touchEvent('touchend', 20, 200));
        expect(setContextMenu).not.toHaveBeenCalled();
        expect(term.focus).not.toHaveBeenCalled();
        overlay.dispatchEvent(touchEvent('touchstart', 20, 200, 2));
        overlay.dispatchEvent(touchEvent('touchend', 20, 200));
        expect(term.focus).not.toHaveBeenCalled();
        overlay.dispatchEvent(touchEvent('touchstart', 20, 200));
        overlay.dispatchEvent(touchEvent('touchend', 20, 200));
        expect(term.focus).toHaveBeenCalledOnce();
      } finally { vi.useRealTimers(); }
    });
    const wheel = (deltaY, deltaMode = 0) => term.handlers.wheel({ deltaY, deltaMode, clientX: 55, clientY: 45 });

    it('일반 버퍼의 보기 모드 휠도 읽기 전용 탐색을 거치며 입력을 보내지 않는다', () => {
      const scrollReadOnly = vi.fn();
      mount({ isReadOnly: () => true, scrollReadOnly });

      expect(wheel(-2000)).toBe(false);
      expect(scrollReadOnly).toHaveBeenCalledWith(-12, { col: 6, row: 3 });
      expect(term.scrollLines).not.toHaveBeenCalled();
      expect(input.push).not.toHaveBeenCalled();

      handle.detach();
      scrollReadOnly.mockClear();
      mount({ isReadOnly: () => true });
      expect(wheel(-60)).toBe(false);
      expect(term.scrollLines).toHaveBeenCalledWith(-3);
      expect(input.push).not.toHaveBeenCalled();
    });

    it('일반 버퍼에서는 픽셀 휠 이벤트를 xterm 기본 처리에 그대로 넘긴다', () => {
      mount();
      const first = wheel(8);
      const second = wheel(8);

      expect(first).toBe(true);
      expect(second).toBe(true);
      expect(term.scrollLines).not.toHaveBeenCalled();
      expect(input.push).not.toHaveBeenCalled();
    });

    /* tmux/vim 은 alt-screen 을 쓴다 — xterm 로컬 스크롤백은 진짜 히스토리가 아니라서
       굴려봐야 빈 화면만 나온다. SGR 휠 리포트를 앱으로 보내야 앱이 스크롤한다.
       (기억: "claude/vim 안에서 휠이 안 먹는다" 회귀의 근원이 이 분기다) */
    it('alt-screen(tmux/vim)에서는 SGR 휠 리포트를 앱으로 보낸다', () => {
      term.buffer.active.type = 'alternate';
      mount();
      wheel(60);

      expect(term.scrollLines).not.toHaveBeenCalled();
      expect(input.push).toHaveBeenCalledTimes(1);
      // 3줄 아래 → 버튼 65 를 3번, 좌표는 (6칸, 3줄) — 55px/10, 45px/20 → 1-based
      expect(input.push.mock.calls[0][0]).toBe('\x1b[<65;6;3M'.repeat(3));
    });

    it('마우스 트래킹이 켜져 있으면 일반 버퍼여도 앱으로 보낸다', () => {
      term.modes.mouseTrackingMode = 'any';
      mount();
      wheel(20);

      expect(term.scrollLines).not.toHaveBeenCalled();
      expect(input.push).toHaveBeenCalled();
    });

    it('위로 굴리면 버튼 64, 아래로 굴리면 65', () => {
      term.buffer.active.type = 'alternate';
      mount();

      wheel(-20);
      expect(input.push.mock.calls[0][0]).toContain('[<64;');

      wheel(20);
      expect(input.push.mock.calls[1][0]).toContain('[<65;');
    });

    it('한 이벤트로 보내는 휠 리포트를 12개로 제한한다 (관성 스크롤이 tmux 를 익사시키지 않게)', () => {
      term.buffer.active.type = 'alternate';
      mount();
      wheel(2000); // 100줄

      const reports = input.push.mock.calls[0][0].match(/\x1b\[</g).length;
      expect(reports).toBe(12);
    });

    it('PTY로 휠을 보낼 때 기존 선택을 지운다', () => {
      term.buffer.active.type = 'alternate';
      term.hasSelection = vi.fn(() => true);
      mount();
      wheel(60);

      expect(term.clearSelection).toHaveBeenCalled();
    });

    it('소켓이 닫혀 있으면 휠 리포트를 보내지 않는다', () => {
      term.buffer.active.type = 'alternate';
      socket = { readyState: 3 };
      mount();
      wheel(60);

      expect(input.push).not.toHaveBeenCalled();
    });

    it('PTY로 라우팅한 휠만 xterm 기본 처리를 막는다', () => {
      term.buffer.active.type = 'alternate';
      mount();
      expect(wheel(60)).toBe(false);
    });
  });

  describe('모바일 터치', () => {
    it('routes wheel events on the overlay through read-only history without terminal input', () => {
      const scrollReadOnly = vi.fn();
      term.buffer.active.type = 'alternate';
      mount({ isMobile: () => true, isReadOnly: () => true, scrollReadOnly });
      const event = new WheelEvent('wheel', { deltaY: -120, clientX: 100, clientY: 200, cancelable: true });
      overlay.dispatchEvent(event);
      expect(scrollReadOnly).toHaveBeenCalledWith(-6, { col: 11, row: 11 });
      expect(event.defaultPrevented).toBe(true);
      expect(input.push).not.toHaveBeenCalled();
      handle.detach();
      scrollReadOnly.mockClear();
      overlay.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      expect(scrollReadOnly).not.toHaveBeenCalled();
    });
    it('uses Ctrl+wheel for view zoom without seeking history', () => {
      const onViewFontSize = vi.fn();
      const scrollReadOnly = vi.fn();
      term.options = { fontSize: 13 };
      mount({ isReadOnly: () => true, scrollReadOnly, onViewFontSize });
      overlay.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true }));
      expect(onViewFontSize).toHaveBeenCalledWith(14);
      expect(scrollReadOnly).not.toHaveBeenCalled();
      expect(input.push).not.toHaveBeenCalled();
    });
    describe('iOS 에서는 탭을 사용자 조작으로 남긴다', () => {
      const setUa = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
      const original = navigator.userAgent;
      afterEach(() => setUa(original));

      it('iOS: touchstart 의 기본 동작을 막지 않고, 스크롤 이동은 계속 막는다', () => {
        setUa('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15');
        mount({ isMobile: () => true });
        const start = touchEvent('touchstart', 100, 200);
        overlay.dispatchEvent(start);
        expect(start.defaultPrevented).toBe(false);
        const move = touchEvent('touchmove', 100, 80);
        overlay.dispatchEvent(move);
        expect(move.defaultPrevented).toBe(true);
        expect(term.scrollLines).toHaveBeenCalledWith(6);
      });

      it('iOS: 탭 뒤에 따라오는 호환 mousedown 이 터미널 포커스를 빼앗지 못한다', () => {
        setUa('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15');
        mount({ isMobile: () => true });
        overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
        overlay.dispatchEvent(touchEvent('touchend', 100, 200));
        const compat = new MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 200, bubbles: true, cancelable: true });
        overlay.dispatchEvent(compat);
        expect(compat.defaultPrevented).toBe(true);
      });

      it('터치가 없던 진짜 마우스 클릭은 막지 않는다', () => {
        mount({ isMobile: () => true });
        const click = new MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 200, bubbles: true, cancelable: true });
        overlay.dispatchEvent(click);
        expect(click.defaultPrevented).toBe(false);
      });

      it('iOS 가 아니면 touchstart 를 예전처럼 막는다', () => {
        setUa('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130 Mobile');
        mount({ isMobile: () => true });
        const start = touchEvent('touchstart', 100, 200);
        overlay.dispatchEvent(start);
        expect(start.defaultPrevented).toBe(true);
      });
    });

    it('세로 드래그는 손가락 이동 거리만큼 스크롤한다', () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
      overlay.dispatchEvent(touchEvent('touchmove', 100, 80));

      expect(term.scrollLines).toHaveBeenCalledWith(6);
    });

    it('작은 터치 이동도 누적해 한 줄마다 스크롤한다', () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
      for (const y of [194, 188, 182]) overlay.dispatchEvent(touchEvent('touchmove', 100, y));
      expect(term.scrollLines).not.toHaveBeenCalled();
      overlay.dispatchEvent(touchEvent('touchmove', 100, 176));
      expect(term.scrollLines).toHaveBeenCalledExactlyOnceWith(1);
    });

    it('tmux 터치 스크롤도 이동 거리를 보존하며 리포트 상한을 지킨다', () => {
      term.buffer.active.type = 'alternate';
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
      overlay.dispatchEvent(touchEvent('touchmove', 100, 80));
      expect(input.push.mock.calls[0][0].match(/\x1b\[<65;/g)).toHaveLength(6);
      overlay.dispatchEvent(touchEvent('touchmove', 100, -320));
      expect(input.push.mock.calls[1][0].match(/\x1b\[<65;/g)).toHaveLength(8);
      expect(term.scrollLines).not.toHaveBeenCalled();
    });

    it('가로 우세 제스처는 스크롤로 치지 않는다', () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
      overlay.dispatchEvent(touchEvent('touchmove', 300, 198)); // 가로 200px, 세로 2px

      expect(term.scrollLines).not.toHaveBeenCalled();
    });

    it('손가락 두 개(핀치 등)는 무시한다', () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 100, 200, 2));
      overlay.dispatchEvent(touchEvent('touchmove', 100, 140, 2));

      expect(term.scrollLines).not.toHaveBeenCalled();
    });

    /* 짧은 탭 → 포커스. touchstart 에서 preventDefault 했으므로 합성 click 이 안 온다 —
       여기서 직접 focus 해야 iOS 키보드가 올라온다. */
    it('짧은 탭은 터미널을 포커스한다 (iOS 키보드)', () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
      overlay.dispatchEvent(touchEvent('touchend', 100, 200));

      expect(term.focus).toHaveBeenCalled();
    });

    /* 도크가 있으면 **첫 탭만** 도크로 넘긴다. 매번 넘기면 터미널에 포커스를 줄 방법이
       사라져 TUI 프롬프트에 엔터 한 번을 못 친다 — 실제로 그렇게 막혔다. */
    it('도크가 있으면 첫 탭은 도크로, 그 다음부터는 터미널로 간다', () => {
      const slot = document.createElement('div');
      slot.setAttribute('data-testid', 'command-input-dock');
      slot.innerHTML = '<textarea></textarea>';
      document.body.appendChild(slot);
      try {
        mount();
        overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
        overlay.dispatchEvent(touchEvent('touchend', 100, 200));
        expect(term.focus).not.toHaveBeenCalled();      // 첫 탭 — 도크가 가져갔다

        overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
        overlay.dispatchEvent(touchEvent('touchend', 100, 200));
        expect(term.focus).toHaveBeenCalled();          // 두 번째부터는 터미널
      } finally {
        slot.remove();
      }
    });

    /* xterm never gets a click on a phone (touchstart is preventDefault'ed), so the tap
       itself has to open the link, inside touchend, or Safari blocks it as a popup. */
    it('링크를 짧게 탭하면 그 링크를 새 창으로 연다', () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      vi.mocked(getLinkAtClient).mockReturnValueOnce('https://claude.ai/oauth/authorize?code=1');
      try {
        mount();
        overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
        overlay.dispatchEvent(touchEvent('touchend', 100, 200));

        expect(open).toHaveBeenCalledWith('https://claude.ai/oauth/authorize?code=1', '_blank', 'noopener,noreferrer');
        expect(term.focus).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    });

    it('링크가 아닌 곳을 탭하면 창을 열지 않고 포커스한다', () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      try {
        mount();
        overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
        overlay.dispatchEvent(touchEvent('touchend', 100, 200));

        expect(open).not.toHaveBeenCalled();
        expect(term.focus).toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    });

    it('스크롤한 뒤의 touchend 는 포커스하지 않는다', () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 100, 200));
      overlay.dispatchEvent(touchEvent('touchmove', 100, 140));
      overlay.dispatchEvent(touchEvent('touchend', 100, 140));

      expect(term.focus).not.toHaveBeenCalled();
    });

    it('starts mobile selection on hold and continues the same drag before opening the menu', async () => {
      let readOnly = false;
      const enter = vi.fn(() => { readOnly = true; });
      window.addEventListener('iterm:mobile-select-mode', enter);
      try {
        mount({ isMobile: () => true, isReadOnly: () => readOnly });
        overlay.dispatchEvent(touchEvent('touchstart', 120, 220));
        overlay.dispatchEvent(touchEvent('touchmove', 122, 222));
        await new Promise(resolve => setTimeout(resolve, 560));
        expect(enter).toHaveBeenCalledOnce();
        expect(term.select).toHaveBeenCalled();
        expect(setContextMenu).not.toHaveBeenCalled();
        overlay.dispatchEvent(touchEvent('touchmove', 160, 260));
        expect(term.select).toHaveBeenLastCalledWith(12, 11, 165);
        const ended = touchEvent('touchend', 160, 260);
        ended.touches = [];
        overlay.dispatchEvent(ended);
        expect(setContextMenu).toHaveBeenCalledOnce();
        expect(term.focus).not.toHaveBeenCalled();
        expect(input.push).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('iterm:mobile-select-mode', enter);
      }
    });

    it('길게 누르면 컨텍스트 메뉴를 연다', async () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 120, 220));
      await new Promise((r) => setTimeout(r, 560)); // LONG_PRESS_MS = 500

      expect(setContextMenu).toHaveBeenCalledWith({ x: 120, y: 220, hasSelection: false, linkUrl: null });
    });

    it('스크롤 중이면 롱프레스가 뜨지 않는다', async () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 120, 220));
      overlay.dispatchEvent(touchEvent('touchmove', 120, 160));
      await new Promise((r) => setTimeout(r, 560));

      expect(setContextMenu).not.toHaveBeenCalled();
    });
  });

  describe('우클릭 메뉴', () => {
    const rightDown = () => container.dispatchEvent(
      new MouseEvent('mousedown', { button: 2, clientX: 30, clientY: 40, bubbles: true, cancelable: true }),
    );

    it('우클릭 mousedown 에서 메뉴를 연다 (원격 TUI 로 새어나가기 전에)', () => {
      mount();
      rightDown();

      expect(setContextMenu).toHaveBeenCalledWith({ x: 30, y: 40, hasSelection: false, linkUrl: null });
    });

    it('뒤따르는 contextmenu 는 중복으로 열지 않는다', () => {
      mount();
      rightDown();
      container.dispatchEvent(new MouseEvent('contextmenu', { clientX: 30, clientY: 40, bubbles: true, cancelable: true }));

      expect(setContextMenu).toHaveBeenCalledTimes(1);
    });

    it('좌클릭은 메뉴를 열지 않는다', () => {
      mount();
      container.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true }));

      expect(setContextMenu).not.toHaveBeenCalled();
    });

    describe('Shift+우클릭은 터미널 앱으로 간다', () => {
      it('우리 메뉴 대신 SGR 우클릭 보고를 누름·뗌 순서로 보낸다', () => {
        mount();
        container.dispatchEvent(new MouseEvent('mousedown', { button: 2, shiftKey: true, bubbles: true, cancelable: true }));
        const menu = new MouseEvent('contextmenu', { shiftKey: true, bubbles: true, cancelable: true });
        container.dispatchEvent(menu);
        document.dispatchEvent(new MouseEvent('mouseup', { button: 2, bubbles: true }));

        expect(setContextMenu).not.toHaveBeenCalled();
        expect(menu.defaultPrevented).toBe(true);
        expect(input.push).toHaveBeenCalledTimes(2);
        expect(input.push.mock.calls[0][0]).toMatch(/^\x1b\[<2;\d+;\d+M$/);
        expect(input.push.mock.calls[1][0]).toMatch(/^\x1b\[<2;\d+;\d+m$/);
      });

      it('모바일에서는 우리 메뉴를 쓴다', () => {
        mount({ isMobile: () => true });
        container.dispatchEvent(new MouseEvent('mousedown', { button: 2, shiftKey: true, bubbles: true, cancelable: true }));

        expect(setContextMenu).toHaveBeenCalledTimes(1);
        expect(input.push).not.toHaveBeenCalled();
      });
    });
  });

  describe('키 가로채기', () => {
    it('Ctrl+Shift+F 는 앱 검색을 연다', () => {
      mount();
      const spy = vi.fn();
      window.addEventListener('terminal:open-search', spy);

      container.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true, bubbles: true }));

      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0][0].detail).toEqual({ sessionId: 's1' });
      window.removeEventListener('terminal:open-search', spy);
    });

    it('F12 는 브라우저에 양보한다', () => {
      mount();
      expect(term.handlers.key(keyEvent({ key: 'F12' }))).toBe(false);
    });

    /* Ctrl+V 는 false 만 돌려 xterm 처리를 막되 preventDefault 는 하지 않는다 —
       그래야 브라우저가 paste 이벤트를 발화하고 권한 없이 클립보드를 읽을 수 있다. */
    it('Ctrl+V 는 xterm 처리만 막고 브라우저 paste 는 살려둔다', () => {
      mount();
      const e = keyEvent({ key: 'v', ctrlKey: true });

      expect(term.handlers.key(e)).toBe(false);
      expect(e.preventDefault).not.toHaveBeenCalled();
    });

    it('선택이 있을 때 Ctrl+Shift+C 는 복사한다', () => {
      term.getSelection = vi.fn(() => 'picked');
      mount();
      const e = keyEvent({ key: 'c', ctrlKey: true, shiftKey: true });

      expect(term.handlers.key(e)).toBe(false);
      expect(copyTextToClipboard).toHaveBeenCalledWith('picked');
    });

    it('선택이 없으면 Ctrl+Shift+C 를 터미널로 흘려보낸다', () => {
      mount();
      expect(term.handlers.key(keyEvent({ key: 'c', ctrlKey: true, shiftKey: true }))).toBe(true);
      expect(copyTextToClipboard).not.toHaveBeenCalled();
    });

    /* 실측 증상: 어떤 기계에서는 드래그로 선택해도 클립보드에 안 들어가는데 화면에는
       "복사됨" 이 뜬다. 원인은 복사가 **제스처 밖**(선택이 멎은 뒤 타이머)에서 돌던 것 —
       파이어폭스는 그 자리에서 거절하고, 크롬도 문서가 포커스를 잃으면 거절한다. */
    it('선택은 마우스를 떼는 그 순간에 복사한다 — 타이머를 기다리지 않는다', async () => {
      term.getSelection = vi.fn(() => 'dragged');
      mount();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      await Promise.resolve();
      expect(copyTextToClipboard).toHaveBeenCalledWith('dragged');
    });

    it('브라우저가 거절하면 "복사됨" 을 띄우지 않는다', async () => {
      vi.mocked(copyTextToClipboard).mockResolvedValueOnce(false);
      term.getSelection = vi.fn(() => 'refused');
      mount();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      expect(setCopyFlash).not.toHaveBeenCalledWith(true);
    });

    it('같은 선택을 두 번 복사하지 않는다', async () => {
      term.getSelection = vi.fn(() => 'same');
      mount();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      await Promise.resolve();
      expect(copyTextToClipboard).toHaveBeenCalledTimes(1);
    });

    /* 윈도우에서 "한영 버튼이 잘 안 눌린다" 의 정체: xterm 이 keydown 을 삼키면 IME 가
       전환 신호를 못 받는다. 우리가 false 를 돌려주되 preventDefault 는 하지 않아야
       브라우저/OS 가 제 일을 한다(Ctrl+V 와 같은 수법). */
    it('한/영·한자 키는 터미널이 삼키지 않는다', () => {
      mount();
      for (const ev of [
        { key: 'HangulMode' }, { key: 'Hangul' }, { key: 'HanjaMode' },
        { key: 'Process' }, { key: 'Unidentified', code: 'Lang1' }, { key: 'Unidentified', keyCode: 21 },
      ]) {
        const e = keyEvent(ev);
        expect(term.handlers.key(e), JSON.stringify(ev)).toBe(false);
        expect(e.preventDefault, JSON.stringify(ev)).not.toHaveBeenCalled();
      }
    });

    it('윈도우 한글 조합 중 물리 영문 키는 xterm이 보내지 않는다', () => {
      mount();
      const event = keyEvent({ key: 'f', code: 'KeyF', keyCode: 70, isComposing: true });

      expect(term.handlers.key(event)).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
    });

    it('평범한 글자는 그대로 터미널로 간다 — 판정이 너무 넓으면 입력이 죽는다', () => {
      expect(isImeModeKey({ key: 'a' })).toBe(false);
      expect(isImeModeKey({ key: 'Enter' })).toBe(false);
      expect(isImeModeKey({ key: '가' })).toBe(false);
    });

    it('keydown 이 아닌 이벤트는 건드리지 않는다', () => {
      mount();
      expect(term.handlers.key(keyEvent({ type: 'keyup', key: 'F12' }))).toBe(true);
    });
  });

  describe('붙여넣기', () => {
    const pasteEvent = (items, text = '') => {
      const e = new Event('paste', { bubbles: true, cancelable: true });
      e.clipboardData = { items, getData: () => text };
      return e;
    };

    it('텍스트는 그대로 터미널에 붙인다', () => {
      mount();
      container.dispatchEvent(pasteEvent([], 'ls -la'));

      expect(term.paste).toHaveBeenCalledWith('ls -la');
    });

    // PTY 는 텍스트만 나른다 — 이미지는 서버에 올리고 그 *경로* 를 대신 입력한다.
    it('이미지는 업로드해서 저장 경로를 붙인다', async () => {
      mount();
      const blob = new File(['x'], 'a.png', { type: 'image/png' });
      container.dispatchEvent(pasteEvent([{ kind: 'file', type: 'image/png', getAsFile: () => blob }]));

      // 두 번째 인자는 pane 의 hostId — 원격이면 그 호스트로 올려야 한다.
      await vi.waitFor(() => expect(uploadImageAndGetPath).toHaveBeenCalledWith(blob, null));
      await vi.waitFor(() => expect(term.paste).toHaveBeenCalledWith('/ws/.pasted/a.webp '));
      expect(setImagePasteState).toHaveBeenCalledWith('uploading');
    });

    it('원격 pane 이면 그 호스트로 올린다 — 로컬에 올리면 상대가 못 여는 경로가 된다', async () => {
      handle.detach();
      handle = attachTerminalInteractions({
        term, container, overlay, input,
        getSocket: () => socket,
        isMobile: () => false,
        sessionId: 's1',
        hostId: 'host-abc',
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        setContextMenu, setCopyFlash, setImagePasteState,
      });
      uploadImageAndGetPath.mockResolvedValue({ path: '/tmp/iterminallist-paste/x.webp' });
      const blob = new Blob(['x'], { type: 'image/png' });
      container.dispatchEvent(Object.assign(new Event('paste', { bubbles: true }), {
        clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => blob }], getData: () => '' },
      }));
      await vi.waitFor(() => expect(uploadImageAndGetPath).toHaveBeenCalledWith(blob, 'host-abc'));
    });

    it('업로드가 실패하면 경로를 붙이지 않고 실패를 알린다', async () => {
      vi.mocked(uploadImageAndGetPath).mockRejectedValueOnce(new Error('boom'));
      mount();
      const blob = new File(['x'], 'a.png', { type: 'image/png' });
      container.dispatchEvent(pasteEvent([{ kind: 'file', type: 'image/png', getAsFile: () => blob }]));

      await vi.waitFor(() => expect(setImagePasteState).toHaveBeenCalledWith('error'));
      expect(term.paste).not.toHaveBeenCalled();
    });

    it('빈 클립보드는 무시한다', () => {
      mount();
      container.dispatchEvent(pasteEvent([], ''));

      expect(term.paste).not.toHaveBeenCalled();
    });
  });

  describe('선택 → 자동 복사', () => {
    it('드래그가 멎으면 한 번만 클립보드에 쓴다', async () => {
      term.getSelection = vi.fn(() => 'dragged');
      mount();

      // 드래그 중에는 매 mousemove 마다 발화한다 — 마지막 것만 살아남아야 한다.
      term.handlers.selection();
      term.handlers.selection();
      term.handlers.selection();
      await new Promise((r) => setTimeout(r, 120)); // SELECTION_SETTLE_MS = 80

      expect(copyTextToClipboard).toHaveBeenCalledTimes(1);
      expect(copyTextToClipboard).toHaveBeenCalledWith('dragged');
    });

    it('모바일에서는 자동 복사하지 않는다 (선택 핸들 조작을 방해한다)', async () => {
      term.getSelection = vi.fn(() => 'dragged');
      mount({ isMobile: () => true });

      term.handlers.selection();
      await new Promise((r) => setTimeout(r, 120));

      expect(copyTextToClipboard).not.toHaveBeenCalled();
    });
  });

  /* tmux/vim 이 마우스 트래킹을 켜도 PC 기본 UX 는 지킨다: 클릭은 앱으로 보내고,
     임계값을 넘겨 끌기 시작할 때만 xterm 선택으로 전환한다. */
  describe('자연스러운 마우스 선택 (마우스 트래킹 중에도)', () => {
    const down = (x, y, target) => {
      const e = new MouseEvent('mousedown', { button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true });
      Object.defineProperty(e, 'target', { value: target ?? term.screenEl });
      container.dispatchEvent(e);
    };
    const move = (x, y) => document.dispatchEvent(
      new MouseEvent('mousemove', { buttons: 1, clientX: x, clientY: y, bubbles: true, cancelable: true }),
    );

    beforeEach(() => { term.modes.mouseTrackingMode = 'any'; });

    it('임계값(5px) 밑의 움직임은 선택으로 치지 않는다 — 클릭은 앱으로 간다', () => {
      mount();
      down(50, 50);
      move(52, 52);

      expect(term.select).not.toHaveBeenCalled();
    });

    it('임계값을 넘겨 끌면 xterm 선택으로 전환한다', () => {
      mount();
      down(50, 50);   // 경계 (5, 2) 0-based
      move(150, 90);  // 경계 (15, 4)

      expect(term.select).toHaveBeenCalled();
      const [column, row, length] = term.select.mock.calls[0];
      expect({ column, row }).toEqual({ column: 5, row: 2 });
      expect(length).toBe(2 * 80 + (15 - 5)); // 두 줄 + 10칸, 끝 경계 뒤 칸은 넣지 않는다
    });

    it.each([-20, 420])('창 밖 y=%s에서 스크롤하며 선택을 이어가고 복사 후 멈춘다', (y) => {
      vi.useFakeTimers();
      try {
        term.buffer.active.viewportY = 50;
        term.scrollLines.mockImplementation((lines) => { term.buffer.active.viewportY += lines; });
        mount();
        down(50, 50);
        move(150, y);
        const initial = term.select.mock.calls.at(-1);
        vi.advanceTimersByTime(200);
        expect(term.scrollLines).toHaveBeenCalled();
        expect(Math.sign(term.scrollLines.mock.calls[0][0])).toBe(y < 0 ? -1 : 1);
        expect(term.select.mock.calls.at(-1)[2]).toBeGreaterThan(initial[2]);
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        const count = term.scrollLines.mock.calls.length;
        vi.advanceTimersByTime(200);
        expect(term.scrollLines).toHaveBeenCalledTimes(count);
      } finally {
        handle?.detach();
        handle = null;
        vi.useRealTimers();
      }
    });

    it.each(['inside', 'blur', 'released', 'detach'])('자동 스크롤 중단: %s', (reason) => {
      vi.useFakeTimers();
      try {
        mount();
        down(50, 50);
        move(150, 420);
        vi.advanceTimersByTime(100);
        expect(term.scrollLines).toHaveBeenCalled();
        if (reason === 'inside') { move(150, 200); }
        if (reason === 'blur') { window.dispatchEvent(new Event('blur')); }
        if (reason === 'released') {
          document.dispatchEvent(new MouseEvent('mousemove', { buttons: 0, bubbles: true }));
        }
        if (reason === 'detach') { handle.detach(); handle = null; }
        const count = term.scrollLines.mock.calls.length;
        vi.advanceTimersByTime(200);
        expect(term.scrollLines).toHaveBeenCalledTimes(count);
      } finally {
        handle?.detach();
        handle = null;
        vi.useRealTimers();
      }
    });

    it('마우스 트래킹이 꺼져 있으면 xterm 기본 선택에 맡긴다', () => {
      term.modes.mouseTrackingMode = 'none';
      mount();
      down(50, 50);
      move(150, 90);

      expect(term.select).not.toHaveBeenCalled();
    });

    it('화면 밖(스크롤바 등)에서 시작한 드래그는 무시한다', () => {
      mount();
      down(50, 50, container);
      move(150, 90);

      expect(term.select).not.toHaveBeenCalled();
    });

    it('버튼을 뗀 뒤의 움직임은 더 이상 선택하지 않는다', () => {
      mount();
      down(50, 50);
      move(150, 90);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      term.select.mockClear();

      move(250, 130);
      expect(term.select).not.toHaveBeenCalled();
    });

    const staleMouseUpIsLeftAlone = () => {
      const up = new MouseEvent('mouseup', { bubbles: true, cancelable: true });
      document.dispatchEvent(up);
      expect(up.defaultPrevented).toBe(false);
    };

    it('창 밖에서 버튼을 떼면 다음 mouseup 을 삼키지 않는다', () => {
      mount();
      down(50, 50);
      move(150, 90);
      // The release happened outside the window: the next move arrives with no button.
      document.dispatchEvent(new MouseEvent('mousemove', { buttons: 0, clientX: 160, clientY: 90, bubbles: true }));
      staleMouseUpIsLeftAlone();
    });

    it('창이 포커스를 잃으면 끌던 선택을 버린다', () => {
      mount();
      down(50, 50);
      move(150, 90);
      window.dispatchEvent(new Event('blur'));
      staleMouseUpIsLeftAlone();
    });

    /* The capture-phase mouseup stops propagation so tmux never sees the drag end —
       which also starved the document mouseup that copies inside the gesture. In a
       tmux pane only the late settle timer was left, and that is the one browsers refuse. */
    it('tmux 안에서 끌어 고른 것도 마우스를 떼는 그 순간에 복사한다', async () => {
      term.getSelection = vi.fn(() => 'dragged in tmux');
      mount();
      down(50, 50);
      move(150, 90);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      await Promise.resolve();

      expect(copyTextToClipboard).toHaveBeenCalledWith('dragged in tmux');
    });
  });

  describe('detach', () => {
    it('걷어낸 뒤에는 리스너가 반응하지 않는다', () => {
      mount();
      handle.detach();
      handle = null;

      container.dispatchEvent(new MouseEvent('mousedown', { button: 2, bubbles: true, cancelable: true }));
      overlay.dispatchEvent(touchEvent('touchstart', 10, 10));
      overlay.dispatchEvent(touchEvent('touchend', 10, 10));

      expect(setContextMenu).not.toHaveBeenCalled();
      expect(term.focus).not.toHaveBeenCalled();
    });

    it('걷어내면 대기 중인 롱프레스도 취소된다', async () => {
      mount();
      overlay.dispatchEvent(touchEvent('touchstart', 10, 10));
      handle.detach();
      handle = null;
      await new Promise((r) => setTimeout(r, 560));

      expect(setContextMenu).not.toHaveBeenCalled();
    });
  });
  describe('input mode link taps', () => {
    afterEach(() => vi.restoreAllMocks());
    const setLine = text => {
      term.buffer.active.getLine = row => row === 0 ? {
        translateToString: (_, start = 0, end = 80) => text.slice(start, end),
        getCell: col => ({ getWidth: () => 1, getChars: () => text[col] || ' ' }),
      } : null;
    };
    it('opens a URL once even when the overlay is inside the container', () => {
      setLine('https://example.com/');
      container.append(overlay);
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      mount({ isMobile: () => true });
      overlay.dispatchEvent(touchEvent('touchstart', 25, 10));
      overlay.dispatchEvent(touchEvent('touchend', 25, 10));
      expect(open).toHaveBeenCalledExactlyOnceWith('https://example.com/', '_blank', 'noopener,noreferrer');
      expect(term.focus).not.toHaveBeenCalled();
    });
    it('opens a file without focusing the keyboard', () => {
      setLine('src/image.png');
      const file = vi.fn();
      mount({ isMobile: () => true, onFileLinkClick: file });
      overlay.dispatchEvent(touchEvent('touchstart', 25, 10));
      overlay.dispatchEvent(touchEvent('touchend', 25, 10));
      expect(file).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'src/image.png' }));
      expect(term.focus).not.toHaveBeenCalled();
    });
    it.each([[100, 10], [25, 100]])('does not open a link after a drag to %s,%s', (x, y) => {
      setLine('https://example.com/');
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      mount({ isMobile: () => true });
      overlay.dispatchEvent(touchEvent('touchstart', 25, 10));
      overlay.dispatchEvent(touchEvent('touchmove', x, y));
      overlay.dispatchEvent(touchEvent('touchend', x, y));
      expect(open).not.toHaveBeenCalled();
    });
  });

});
