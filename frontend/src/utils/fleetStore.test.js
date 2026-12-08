import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFleetStore } from './fleetStore';

/**
 * 이 요청은 백엔드에서 **호스트당 SSH 한 번**이다. 그래서 잠글 것은 화면 내용이 아니라
 * "몇 번 나가는가" 다 — 열 때 한 번, 새로고침 때 한 번. 시계로는 나가지 않는다.
 */
describe('fleetStore', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = (targets = [{ address: '1.1' }], isHidden = () => false) => {
    const fetcher = vi.fn().mockResolvedValue({ targets, machines: [] });
    return { fetcher, store: createFleetStore({ fetcher, isHidden }) };
  };

  it('열 때 한 번 읽고, 열어 둔 채로는 다시 읽지 않는다', async () => {
    const { fetcher, store } = make();
    const off = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    off();
  });

  it('새로고침은 신선도와 무관하게 다시 읽는다', async () => {
    const { fetcher, store } = make();
    const off = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    await store.refresh();
    expect(fetcher).toHaveBeenCalledTimes(2);
    off();
  });

  it('숨은 탭에서 열리면 나가지 않는다', async () => {
    const { fetcher, store } = make([], () => true);
    const off = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetcher).not.toHaveBeenCalled();
    off();
  });

  it('두 번째 구독은 신선하면 재조회하지 않는다', async () => {
    const { fetcher, store } = make();
    const off1 = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const off2 = store.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    off1(); off2();
  });

  it('실패해도 직전 그림을 지우지 않는다 — 빈 판은 "전부 멈췄다" 로 읽힌다', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ targets: [{ address: '1.1' }], machines: [] })
      .mockRejectedValueOnce(new Error('boom'));
    const store = createFleetStore({ fetcher, isHidden: () => false });
    const seen = [];
    const off = store.subscribe((s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    await store.refresh();
    const last = seen[seen.length - 1];
    expect(last.targets).toEqual([{ address: '1.1' }]);
    expect(last.error).toBe('boom');
    off();
  });

  it('동시에 여러 번 불러도 한 번만 나간다', async () => {
    let resolve;
    const fetcher = vi.fn(() => new Promise((r) => { resolve = () => r({ targets: [], machines: [] }); }));
    const store = createFleetStore({ fetcher, isHidden: () => false });
    store.refresh(); store.refresh(); store.refresh();
    expect(fetcher).toHaveBeenCalledTimes(1);
    resolve();
  });
});
