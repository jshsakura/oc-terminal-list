import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import attachMobileViewSelection from './attachMobileViewSelection';

describe('mobile view selection', () => {
  let term, overlay, api, locked, scroll, menu, file, open, zoom;
  const touch = (type, x, y, count = 1) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : Array.isArray(x) ? x
      : Array.from({ length: count }, () => ({ clientX: x, clientY: y })) });
    overlay.dispatchEvent(event);
  };
  beforeEach(() => {
    vi.useFakeTimers();
    locked = true;
    overlay = document.createElement('div');
    document.body.append(overlay);
    const text = 'alpha beta https://example.com src/main.js:12';
    const line = { translateToString: (_, start = 0, end = 80) => text.slice(start, end),
      getCell: col => ({ getWidth: () => 1, getChars: () => text[col] || ' ' }) };
    term = { cols: 80, rows: 20, element: overlay, options: { fontSize: 13 },
      _core: { _renderService: { dimensions: { css: { cell: { width: 10, height: 20 } } } } },
      buffer: { active: { viewportY: 0, getLine: row => row === 0 ? line : null } },
      select: vi.fn(), clearSelection: vi.fn(), hasSelection: () => term.select.mock.calls.length > 0 };
    overlay.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 400 });
    scroll = vi.fn(); menu = vi.fn(); file = vi.fn(); zoom = vi.fn();
    open = vi.spyOn(window, 'open').mockImplementation(() => null);
    api = attachMobileViewSelection({ term, overlay, isReadOnly: () => locked,
      scroll, setContextMenu: menu, onFileLinkClick: file, onViewFontSize: zoom });
  });
  afterEach(() => { api.detach(); overlay.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('selects a word on hold, extends the range on vertical drag, then offers copy', () => {
    touch('touchstart', 15, 10);
    touch('touchmove', 17, 12); // Finger jitter must not cancel a hold.
    vi.advanceTimersByTime(510);
    expect(term.select).toHaveBeenLastCalledWith(0, 0, 5);
    touch('touchmove', 105, 30);
    expect(term.select).toHaveBeenLastCalledWith(0, 0, 91);
    touch('touchend', 105, 30);
    expect(menu).toHaveBeenCalledWith(expect.objectContaining({ hasSelection: true }));
    expect(scroll).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it('selects by horizontal drag, including a reversed range', () => {
    touch('touchstart', 95, 10);
    touch('touchmove', 15, 10);
    touch('touchend', 15, 10);
    // 경계 사이를 고른다: x=95 → 경계 10, x=15 → 경계 2. 손가락이 걸친 칸은 반을 넘어야 든다.
    expect(term.select).toHaveBeenLastCalledWith(2, 0, 8);
    expect(scroll).not.toHaveBeenCalled();
  });
  it('extends a completed selection on later drags in both directions and across rows', () => {
    term.getSelectionPosition = () => {
      const [col, row, length] = term.select.mock.calls.at(-1) || [];
      if (length === undefined) { return undefined; }
      const end = row * term.cols + col + length;
      return { start: { x: col, y: row }, end: { x: end % term.cols, y: Math.floor(end / term.cols) } };
    };
    touch('touchstart', 25, 10);
    touch('touchmove', 65, 10);
    touch('touchend', 65, 10);
    expect(term.select).toHaveBeenLastCalledWith(3, 0, 4);
    touch('touchstart', 65, 10);
    touch('touchmove', 85, 10);
    touch('touchend', 85, 10);
    expect(term.select).toHaveBeenLastCalledWith(3, 0, 6);
    touch('touchstart', 25, 10);
    touch('touchmove', 5, 10);
    touch('touchend', 5, 10);
    expect(term.select).toHaveBeenLastCalledWith(1, 0, 8);
    touch('touchstart', 85, 10);
    touch('touchmove', 85, 30);
    touch('touchend', 85, 30);
    expect(term.select).toHaveBeenLastCalledWith(1, 0, 88);
    expect(scroll).not.toHaveBeenCalled();
  });

  it.each([
    [85, 65, 3, 4],
    [35, 55, 6, 3],
    [85, 15, 2, 1],
  ])('shrinks or crosses the nearest edge from %s to %s', (startX, endX, col, length) => {
    term.getSelectionPosition = () => ({ start: { x: 3, y: 0 }, end: { x: 9, y: 0 } });
    touch('touchstart', startX, 10);
    touch('touchmove', endX, 10);
    touch('touchend', endX, 10);
    expect(term.select).toHaveBeenLastCalledWith(col, 0, length);
    expect(scroll).not.toHaveBeenCalled();
  });

  it('preserves an existing selection on another hold instead of replacing it with a word', () => {
    term.getSelectionPosition = () => ({ start: { x: 0, y: 0 }, end: { x: 9, y: 0 } });
    touch('touchstart', 65, 10);
    vi.advanceTimersByTime(600);
    touch('touchend', 65, 10);
    expect(term.select).not.toHaveBeenCalled();
    expect(term.clearSelection).not.toHaveBeenCalled();
  });

  it('vertical swipes keep scrolling without opening links or selecting', () => {
    touch('touchstart', 150, 10);
    touch('touchmove', 150, 110);
    vi.advanceTimersByTime(600);
    touch('touchend', 150, 110);
    expect(scroll).toHaveBeenCalledWith(-50, 150, 110);
    expect(term.select).not.toHaveBeenCalled();
    expect(menu).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it('pinches both directions within font limits without scrolling, selecting or opening links', () => {
    touch('touchstart', 150, 10);
    touch('touchstart', [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 100 }]);
    touch('touchmove', [{ clientX: 50, clientY: 100 }, { clientX: 250, clientY: 100 }]);
    expect(zoom).toHaveBeenLastCalledWith(26);
    touch('touchmove', [{ clientX: 0, clientY: 100 }, { clientX: 400, clientY: 100 }]);
    expect(zoom).toHaveBeenLastCalledWith(28);
    touch('touchmove', [{ clientX: 140, clientY: 100 }, { clientX: 160, clientY: 100 }]);
    expect(zoom).toHaveBeenLastCalledWith(8);
    vi.advanceTimersByTime(600);
    touch('touchend', 150, 10);
    expect(scroll).not.toHaveBeenCalled();
    expect(term.select).not.toHaveBeenCalled();
    expect(menu).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it('ends a pinch when one finger remains and requires a fresh touch before scrolling', () => {
    touch('touchstart', [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 100 }]);
    touch('touchmove', 150, 200);
    touch('touchmove', 150, 300);
    touch('touchend', 150, 300);
    expect(scroll).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    touch('touchstart', 150, 100);
    touch('touchmove', 150, 200);
    expect(scroll).toHaveBeenCalledWith(-50, 150, 200);
  });
  it('taps open URLs and local file links, without treating a URL hold as a click', () => {
    touch('touchstart', 150, 10); touch('touchend', 150, 10);
    expect(open).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
    touch('touchstart', 350, 10); touch('touchend', 350, 10);
    expect(file).toHaveBeenCalledWith(expect.objectContaining({ path: 'src/main.js', line: 12 }));
    touch('touchstart', 150, 10); vi.advanceTimersByTime(510); touch('touchend', 150, 10);
    expect(open).toHaveBeenCalledOnce();
    expect(menu).toHaveBeenCalledWith(expect.objectContaining({ linkUrl: 'https://example.com' }));
  });
  it('opens and offers the whole hard-wrapped URL from its continuation', () => {
    const url = `https://example.com/${'part/'.repeat(16)}end`;
    const parts = [url.slice(0, 78), `    ${url.slice(78)}`];
    term.buffer.active.getLine = row => row < parts.length ? {
      isWrapped: false,
      translateToString: (_, start = 0, end = 80) => parts[row].padEnd(80).slice(start, end),
      getCell: col => ({ getWidth: () => 1, getChars: () => parts[row][col] || '' }),
    } : null;

    touch('touchstart', 65, 30); touch('touchend', 65, 30);
    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
    touch('touchstart', 65, 30); vi.advanceTimersByTime(510); touch('touchend', 65, 30);
    expect(menu).toHaveBeenCalledWith(expect.objectContaining({ linkUrl: url }));
    expect(open).toHaveBeenCalledOnce();
  });
  describe('with a selection already up', () => {
    // "cdef" on row 0: cols 2..5, end edge exclusive.
    beforeEach(() => {
      term.hasSelection = () => true;
      term.getSelectionPosition = () => ({ start: { x: 2, y: 0 }, end: { x: 6, y: 0 } });
    });
    it('a horizontal drag grows the selection forward and backward', () => {
      touch('touchstart', 60, 10); touch('touchmove', 80, 10); touch('touchend', 80, 10);
      expect(term.select).toHaveBeenLastCalledWith(2, 0, 6);
      touch('touchstart', 30, 10); touch('touchmove', 2, 10); touch('touchend', 2, 10);
      expect(term.select).toHaveBeenLastCalledWith(0, 0, 6);
    });
    it('a drag can reach into the next line', () => {
      // Mostly sideways (dx 35 > dy 20), so it extends rather than scrolls: edge 10 on row 1.
      touch('touchstart', 60, 10); touch('touchmove', 95, 30); touch('touchend', 95, 30);
      expect(term.select).toHaveBeenLastCalledWith(2, 0, 88);
    });
    it('a vertical swipe still scrolls instead of extending', () => {
      touch('touchstart', 150, 10); touch('touchmove', 150, 110); touch('touchend', 150, 110);
      expect(scroll).toHaveBeenCalled();
      expect(term.select).not.toHaveBeenCalled();
    });
    it('keeps the original range when dragging in from outside', () => {
      touch('touchstart', 90, 10); touch('touchmove', 40, 10); touch('touchend', 40, 10);
      expect(term.select).toHaveBeenLastCalledWith(2, 0, 4);
    });
    it('clears a selection on a short tap inside it', () => {
      touch('touchstart', 40, 10); touch('touchend', 40, 10);
      expect(term.clearSelection).toHaveBeenCalledOnce();
      expect(menu).not.toHaveBeenCalled();
    });
    it('a tap clears the selection and a hold does not replace it with a word', () => {
      touch('touchstart', 150, 10); vi.advanceTimersByTime(600); touch('touchend', 150, 10);
      expect(term.select).not.toHaveBeenCalled();
      expect(term.clearSelection).toHaveBeenCalled();
    });
  });
  it('cancels interrupted, multi-touch and unlocked gestures', () => {
    touch('touchstart', 150, 10); touch('touchcancel', 150, 10);
    vi.advanceTimersByTime(600); touch('touchend', 150, 10);
    touch('touchstart', 150, 10); touch('touchstart', 150, 10, 2);
    vi.advanceTimersByTime(600); touch('touchend', 150, 10);
    touch('touchstart', 150, 10); locked = false;
    vi.advanceTimersByTime(600); touch('touchend', 150, 10);
    expect(term.select).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(menu).not.toHaveBeenCalled();
  });
  it('also selects using a mouse in a narrow viewport', () => {
    overlay.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 15, clientY: 10, bubbles: true }));
    document.dispatchEvent(new MouseEvent('mousemove', { buttons: 1, clientX: 65, clientY: 10 }));
    document.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 65, clientY: 10 }));
    expect(term.select).toHaveBeenLastCalledWith(2, 0, 5);
    expect(menu).toHaveBeenCalledWith(expect.objectContaining({ hasSelection: true }));
  });
});
