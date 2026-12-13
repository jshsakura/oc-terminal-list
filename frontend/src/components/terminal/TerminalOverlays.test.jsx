import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { AuthPromptOverlay, TerminalContextMenu, TerminalEdgeGutter, shortLinkLabel } from './TerminalOverlays';

const themeUi = {
  base: '#11111b',
  surface0: '#1e1e2e',
  surface1: '#313244',
  border: '#45475a',
  text: '#cdd6f4',
  subtext: '#a6adc8',
  accent: '#89b4fa',
  warning: '#f9e2af',
  danger: '#f38ba8',
};

const t = (key) => key; // 라벨 = 키 — 어떤 항목이 떴는지로만 판단한다

describe('TerminalEdgeGutter', () => {
  // 분수 셀 잔여를 테마색으로 마감한다. 1px 미만은 눈에 안 보이므로 아예 그리지 않는다.
  it('잔여가 1px 이상일 때만 그린다', () => {
    const { queryByTestId, rerender } = render(<TerminalEdgeGutter right={0.4} bottom={0.4} themeUi={themeUi} />);
    expect(queryByTestId('terminal-edge-gutter-right')).toBeNull();

    rerender(<TerminalEdgeGutter right={3} bottom={0} themeUi={themeUi} />);
    expect(queryByTestId('terminal-edge-gutter-right')).toBeTruthy();
  });

  it('우측과 하단을 독립적으로 그린다', () => {
    const { queryByTestId } = render(<TerminalEdgeGutter right={0} bottom={5} themeUi={themeUi} />);
    expect(queryByTestId('terminal-edge-gutter-right')).toBeNull();
    expect(queryByTestId('terminal-edge-gutter-bottom')).toBeTruthy();
  });
});

/* SSH keyboard-interactive (TOTP/OTP/2FA). 여기가 깨지면 MFA 를 쓰는 호스트에
   아예 못 붙는다 — 그런데 정작 마우스로는 재현이 잘 안 된다. */
describe('AuthPromptOverlay', () => {
  const prompt = {
    name: 'Verification',
    instructions: 'Enter your code',
    prompts: [{ prompt: 'OTP:', echo: false }],
  };

  const renderPrompt = (over = {}) => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const utils = render(
      <AuthPromptOverlay
        prompt={over.prompt || prompt}
        themeUi={themeUi}
        t={t}
        onSubmit={onSubmit}
        onCancel={onCancel}
      />
    );
    return { ...utils, onSubmit, onCancel };
  };

  it('제목·안내문·입력칸을 보여준다', () => {
    renderPrompt();
    expect(screen.getByText('Verification')).toBeTruthy();
    expect(screen.getByText('Enter your code')).toBeTruthy();
    expect(screen.getByText('OTP:')).toBeTruthy();
  });

  // echo=false = 화면에 안 보여야 하는 값(비밀번호/OTP). 그대로 노출되면 어깨너머로 새어나간다.
  it('echo=false 는 가려서 입력받고, echo=true 는 그대로 보여준다', () => {
    const { container, rerender } = renderPrompt();
    expect(container.querySelector('input').type).toBe('password');

    rerender(
      <AuthPromptOverlay
        prompt={{ prompts: [{ prompt: 'User:', echo: true }] }}
        themeUi={themeUi}
        t={t}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(container.querySelector('input').type).toBe('text');
  });

  it('입력한 값을 순서대로 모아 제출한다', () => {
    const { container, onSubmit } = renderPrompt({
      prompt: { prompts: [{ prompt: 'A:' }, { prompt: 'B:' }] },
    });
    const [a, b] = container.querySelectorAll('input');

    fireEvent.change(a, { target: { value: '111' } });
    fireEvent.change(b, { target: { value: '222' } });
    fireEvent.submit(container.querySelector('form'));

    expect(onSubmit).toHaveBeenCalledWith(['111', '222']);
  });

  it('취소 버튼과 backdrop 클릭이 모두 취소한다', () => {
    const { container, onCancel } = renderPrompt();

    fireEvent.click(screen.getByText('cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);

    fireEvent.click(container.firstChild); // backdrop
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('카드 안을 클릭해도 닫히지 않는다', () => {
    const { container, onCancel } = renderPrompt();
    fireEvent.click(container.querySelector('form'));
    expect(onCancel).not.toHaveBeenCalled();
  });

  // 폰에서 OTP 앱을 오가며 손으로 옮겨치는 건 고역이라 붙여넣기 버튼을 준다.
  it('붙여넣기 버튼이 클립보드 값을 첫 칸에 채운다', async () => {
    Object.assign(navigator, { clipboard: { readText: vi.fn(async () => '  654321  ') } });
    const { container } = renderPrompt();

    await act(async () => { fireEvent.click(screen.getByText('paste')); });

    expect(container.querySelector('input').value).toBe('654321'); // 공백 trim
  });

  it('클립보드 권한이 없어도 터지지 않는다', async () => {
    Object.assign(navigator, { clipboard: { readText: vi.fn(async () => { throw new Error('denied'); }) } });
    const { container } = renderPrompt();

    await act(async () => { fireEvent.click(screen.getByText('paste')); });

    expect(container.querySelector('input').value).toBe('');
  });
});

describe('TerminalContextMenu', () => {
  const baseProps = () => ({
    x: 10,
    y: 10,
    hasSelection: false,
    themeUi,
    t,
    onCopy: vi.fn(),
    onCopyAll: vi.fn(),
    onPaste: vi.fn(),
    onPasteToInput: vi.fn(),
    onScrollToBottom: vi.fn(),
    onClose: vi.fn(),
  });

  beforeEach(() => {
    // 메뉴는 마운트 후 0ms 타이머로 바깥클릭 리스너를 단다.
    vi.useRealTimers();
  });

  it('선택이 있을 때만 "복사" 를 보여주고 누르면 onCopy 가 실행된다', () => {
    const props = baseProps();
    const { rerender } = render(<TerminalContextMenu {...props} />);
    expect(screen.queryByRole('button', { name: 'copy' })).toBeNull();

    rerender(<TerminalContextMenu {...props} hasSelection />);
    fireEvent.click(screen.getByRole('button', { name: 'copy' }));
    expect(props.onCopy).toHaveBeenCalledOnce();
  });

  it('입력창에 붙여넣기는 콜백이 있으면 선택이 없어도 실행된다', () => {
    const props = baseProps();
    render(<TerminalContextMenu {...props} isMobile hasSelection={false} />);
    const item = screen.getByRole('button', { name: 'pasteToInput' });
    expect(item).toBeEnabled();
    fireEvent.click(item);
    expect(props.onPasteToInput).toHaveBeenCalledOnce();
  });

  it('입력창에 붙여넣기 콜백이 없으면 그 항목을 감춘다', () => {
    render(<TerminalContextMenu {...baseProps()} onPasteToInput={null} isMobile />);
    expect(screen.queryByRole('button', { name: 'pasteToInput' })).toBeNull();
    expect(screen.getByRole('button', { name: 'paste' })).toBeTruthy();
  });

  it('선택 항목은 콜백이 있을 때만 나온다 (파일 보내기 / 새로고침)', () => {
    const props = baseProps();
    const { rerender } = render(<TerminalContextMenu {...props} />);
    expect(screen.queryByText('sendFile')).toBeNull();
    expect(screen.queryByText('refresh')).toBeNull();

    rerender(<TerminalContextMenu {...props} onUploadFile={vi.fn()} onRefresh={vi.fn()} />);
    expect(screen.getByText('sendFile')).toBeTruthy();
    expect(screen.getByText('refresh')).toBeTruthy();
  });

  it('항목을 누르면 그 액션이 실행된다', () => {
    const props = baseProps();
    render(<TerminalContextMenu {...props} hasSelection={true} />);

    fireEvent.click(screen.getByText('copyAll'));
    expect(props.onCopyAll).toHaveBeenCalled();

    fireEvent.click(screen.getByText('scrollToBottom'));
    expect(props.onScrollToBottom).toHaveBeenCalled();
  });

  // Phones have no drag-select, so the text view sits right under the link/copy items there.
  it('모바일에서는 링크·복사 바로 다음에 "텍스트로 보기" 를 둔다', () => {
    const links = [{ kind: 'web', text: 'https://example.com' }];
    render(<TerminalContextMenu {...baseProps()} isMobile hasSelection links={links} onCopyLink={vi.fn()} onScreenDump={vi.fn()} />);
    const labels = screen.getAllByRole('button').map((b) => b.textContent);
    expect(labels.slice(0, 4)).toEqual(['copyLink', 'copy', 'viewAsText', 'copyAll']);
  });

  it('데스크탑에서는 "텍스트로 보기" 가 맨 마지막이고 선택 힌트를 보여준다', () => {
    render(<TerminalContextMenu {...baseProps()} onScreenDump={vi.fn()} />);
    const labels = screen.getAllByRole('button').map((b) => b.textContent);
    expect(labels[labels.length - 1]).toBe('viewAsText');
    expect(screen.getByText(/selectHint/)).toBeTruthy();
  });

  it('모바일에서는 선택 힌트를 보여주지 않는다', () => {
    render(<TerminalContextMenu {...baseProps()} isMobile />);
    expect(screen.queryByText(/selectHint/)).toBeNull();
  });


  it('Escape 로 닫는다', async () => {
    const props = baseProps();
    render(<TerminalContextMenu {...props} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); // 리스너 부착 대기

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalled();
  });

  it('바깥을 누르면 닫는다', async () => {
    const props = baseProps();
    render(<TerminalContextMenu {...props} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });

    fireEvent.mouseDown(document.body);
    expect(props.onClose).toHaveBeenCalled();
  });

  /* 모바일에선 터미널이 touchstart 를 preventDefault 해서 합성 mousedown 이 안 온다 —
     touchstart 도 같이 듣지 않으면 롱프레스로 연 메뉴가 바깥 탭으로 안 닫힌다. */
  it('모바일에서 바깥을 터치해도 닫는다', async () => {
    const props = baseProps();
    render(<TerminalContextMenu {...props} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });

    fireEvent.touchStart(document.body);
    expect(props.onClose).toHaveBeenCalled();
  });

  it('메뉴 안을 눌러도 닫히지 않는다', async () => {
    const props = baseProps();
    render(<TerminalContextMenu {...props} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });

    fireEvent.mouseDown(screen.getByText('copyAll'));
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('우클릭(button=2)은 닫힘으로 치지 않는다', async () => {
    const props = baseProps();
    render(<TerminalContextMenu {...props} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });

    fireEvent.mouseDown(document.body, { button: 2 });
    expect(props.onClose).not.toHaveBeenCalled();
  });

  // 화면 오른쪽/아래 끝에서 열면 메뉴가 잘려 나간다 — 안쪽으로 끌어당긴다.
  it('keeps a long context menu within the visible viewport as the keyboard changes its bounds', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const viewport = Object.assign(new EventTarget(), { height: 160, width: 240, offsetTop: 80, offsetLeft: 0 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 160, height: 500 });
    try {
      const { container } = render(<TerminalContextMenu {...baseProps()} isMobile x={230} y={700} />);
      const menu = container.firstChild;
      expect(menu.style.maxHeight).toBe('144px');
      expect(menu.style.top).toBe('88px');
      expect(menu.style.overflowY).toBe('auto');
      expect(menu.style.opacity).toBe('1');
      viewport.height = 120;
      viewport.offsetTop = 90;
      act(() => viewport.dispatchEvent(new Event('resize')));
      expect(menu.style.maxHeight).toBe('104px');
      expect(menu.style.top).toBe('98px');
    } finally {
      vi.restoreAllMocks();
      if (original) Object.defineProperty(window, 'visualViewport', original);
      else delete window.visualViewport;
    }
  });

  it('화면 밖으로 넘칠 위치면 안쪽으로 당겨서 띄운다', () => {
    Object.defineProperty(window, 'innerWidth', { value: 400, writable: true });
    Object.defineProperty(window, 'innerHeight', { value: 300, writable: true });
    const rect = { width: 160, height: 200 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect);

    const { container } = render(<TerminalContextMenu {...baseProps()} x={390} y={290} />);
    const menu = container.firstChild;

    // 오른쪽/아래 끝 - 크기 - 여백(8)
    expect(menu.style.left).toBe('232px'); // 400 - 160 - 8
    expect(menu.style.top).toBe('92px');   // 300 - 200 - 8
    vi.restoreAllMocks();
  });

  // 링크 복사 — links + onCopyLink 이 있을 때만
  it('링크가 하나면 "링크 복사" 를 보여주고 누르면 그 텍스트로 onCopyLink 를 부른다', () => {
    const onCopyLink = vi.fn();
    render(<TerminalContextMenu {...baseProps()} links={[{ kind: 'web', text: 'https://example.com/a' }]} onCopyLink={onCopyLink} />);
    fireEvent.click(screen.getByText('copyLink'));
    expect(onCopyLink).toHaveBeenCalledWith('https://example.com/a');
  });

  it('파일 경로 하나면 "경로 복사" 로 보여준다', () => {
    const onCopyLink = vi.fn();
    render(<TerminalContextMenu {...baseProps()} links={[{ kind: 'file', text: 'src/a.js:12' }]} onCopyLink={onCopyLink} />);
    expect(screen.queryByText('copyLink')).toBeNull();
    fireEvent.click(screen.getByText('copyPath'));
    expect(onCopyLink).toHaveBeenCalledWith('src/a.js:12');
  });

  it('링크가 여럿이면 각각 짧은 이름으로 보여주고 고른 것을 복사한다', () => {
    const onCopyLink = vi.fn();
    const links = [
      { kind: 'web', text: 'https://www.github.com/org/repo/pull/12' },
      { kind: 'file', text: 'src/components/Button.tsx:12' },
    ];
    render(<TerminalContextMenu {...baseProps()} links={links} onCopyLink={onCopyLink} />);
    expect(screen.queryByText('copyLink')).toBeNull();
    const first = screen.getByText(shortLinkLabel(links[0].text));
    expect(first.textContent).toBe('github.com/org/repo/pull/12');
    expect(first.closest('button').title).toBe(links[0].text);
    fireEvent.click(screen.getByText(shortLinkLabel(links[1].text)));
    expect(onCopyLink).toHaveBeenCalledWith('src/components/Button.tsx:12');
  });

  it('shortLinkLabel 은 스킴·www 를 떼고 긴 것은 말줄임한다', () => {
    expect(shortLinkLabel('https://www.example.com/x')).toBe('example.com/x');
    const long = shortLinkLabel(`https://example.com/${'a'.repeat(60)}`);
    expect(long.length).toBe(32);
    expect(long.endsWith('…')).toBe(true);
  });

  it('links 가 비어 있으면 링크 항목을 감춘다', () => {
    render(<TerminalContextMenu {...baseProps()} onCopyLink={vi.fn()} />);
    expect(screen.queryByText('copyLink')).toBeNull();
  });

  it('onCopyLink 이 없으면 links 가 있어도 감춘다', () => {
    render(<TerminalContextMenu {...baseProps()} links={[{ kind: 'web', text: 'https://example.com' }]} />);
    expect(screen.queryByText('copyLink')).toBeNull();
  });

  // 텍스트로 보기 — onScreenDump 가 있을 때만
  it('onScreenDump 가 있으면 "텍스트로 보기" 항목을 보여준다', () => {
    render(<TerminalContextMenu {...baseProps()} onScreenDump={vi.fn()} />);
    expect(screen.getByText('viewAsText')).toBeTruthy();
  });

  it('onScreenDump 가 없으면 "텍스트로 보기" 항목을 감춘다', () => {
    render(<TerminalContextMenu {...baseProps()} />);
    expect(screen.queryByText('viewAsText')).toBeNull();
  });

  it('"텍스트로 보기" 항목을 누르면 onScreenDump 가 실행된다', () => {
    const onScreenDump = vi.fn();
    render(<TerminalContextMenu {...baseProps()} onScreenDump={onScreenDump} />);
    fireEvent.click(screen.getByText('viewAsText'));
    expect(onScreenDump).toHaveBeenCalled();
  });
});
