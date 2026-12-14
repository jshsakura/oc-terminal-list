import { describe, it, expect } from 'vitest';
import { findPaneAddress, paneMemoryNotice } from './paneMemoryNotice';

const tabs = [
  { id: 'a', addressNumber: 1, sessionId: 's-solo', panes: [] },
  { id: 'b', addressNumber: 3, panes: [{ sessionId: 's-left' }, { sessionId: 's-right', addressNumber: 2 }] },
];

describe('paneMemoryNotice', () => {
  it('세션이 있는 pane 의 주소를 찾는다', () => {
    expect(findPaneAddress(tabs, 's-right')).toBe('3.2');
    expect(findPaneAddress(tabs, 's-left')).toBe('3.1');
    expect(findPaneAddress(tabs, 's-solo')).toBe('1.1');
    expect(findPaneAddress(tabs, 'nope')).toBe(null);
  });

  it('주소와 상한을 넣고, 서버는 그대로라는 것을 말한다', () => {
    const text = paneMemoryNotice(tabs, { sessionId: 's-right', limit: '8G' });
    expect(text).toContain('#3.2');
    expect(text).toContain('8G');
    expect(text).toContain('서버와 다른 탭은 그대로입니다');
  });

  it('탭을 못 찾아도 알린다', () => {
    expect(paneMemoryNotice([], { sessionId: 'x', limit: '8G' })).toContain('한 터미널');
  });
});
