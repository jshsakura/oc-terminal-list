/**
 * 서버의 pane 칸막이(backend/pane_guard.py)가 메모리 상한에 걸린 프로세스를 멈췄을 때 띄울 문구.
 *
 * 멈춘 것은 그 pane 안의 가장 큰 프로세스 하나뿐이다. 서버와 다른 탭은 그대로라는 것,
 * 그리고 같은 명령을 그대로 다시 돌리면 또 멈춘다는 것을 알려야 한다.
 */

/** 세션 ID 로 탭 주소("3.2")를 찾는다. 못 찾으면 null. */
export const findPaneAddress = (tabs, sessionId) => {
  if (!sessionId) return null;
  const list = tabs || [];
  for (let tIdx = 0; tIdx < list.length; tIdx += 1) {
    const tab = list[tIdx];
    const tabNo = tab?.addressNumber ?? tIdx + 1;
    const panes = tab?.panes || [];
    for (let pIdx = 0; pIdx < panes.length; pIdx += 1) {
      if (panes[pIdx]?.sessionId === sessionId) {
        return `${tabNo}.${panes[pIdx].addressNumber ?? pIdx + 1}`;
      }
    }
    if (tab?.sessionId === sessionId) return `${tabNo}.1`;
  }
  return null;
};

export const paneMemoryNotice = (tabs, payload, t = () => null) => {
  const address = findPaneAddress(tabs, payload?.sessionId);
  const limit = payload?.limit || '';
  const template = t('paneMemoryLimitHit')
    || '{where} 의 메모리가 상한 {limit} 을 넘어 그 안의 가장 큰 프로세스를 멈췄습니다. 서버와 다른 탭은 그대로입니다. 같은 명령을 그대로 다시 돌리면 또 멈춥니다';
  const where = address ? `#${address}` : (t('paneMemoryLimitSomePane') || '한 터미널');
  return template.replace('{where}', where).replace('{limit}', limit);
};
