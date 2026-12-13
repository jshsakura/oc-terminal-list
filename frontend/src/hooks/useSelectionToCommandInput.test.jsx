import { useState } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import useSelectionToCommandInput, { SELECTION_TO_COMMAND_INPUT_EVENT } from './useSelectionToCommandInput';

afterEach(cleanup);
const selected = { text: '  선택한 원문\n두 번째 줄  ', tabId: 'tab-2', paneId: 'pane-2', sessionId: 'session-2' };
const dispatch = (detail = selected) => window.dispatchEvent(new CustomEvent(SELECTION_TO_COMMAND_INPUT_EVENT, { detail }));
const setup = (initial = '', overrides = {}) => {
  const callbacks = { isSourceAvailable: vi.fn(() => true), onActivateSource: vi.fn(), ...overrides };
  const hook = renderHook((props) => {
    const [text, setText] = useState(initial);
    const [open, setOpen] = useState(false);
    useSelectionToCommandInput({ ...callbacks, ...props, setCommandText: setText, setCommandInputOpen: setOpen });
    return { text, open };
  });
  return { ...hook, ...callbacks };
};

it('opens quick input with the exact selection and activates its source pane', async () => {
  const test = setup();
  await act(async () => { dispatch(); });
  expect(test.onActivateSource).toHaveBeenCalledWith(selected);
  expect(test.result.current).toEqual({ text: selected.text, open: true });
});

it('preserves an existing draft and appends the selection on a new line', async () => {
  const test = setup('기존 명령');
  await act(async () => { dispatch(); });
  expect(test.result.current.text).toBe('기존 명령\n' + selected.text);
});

it('keeps an existing trailing newline without adding another separator', async () => {
  const test = setup('기존 명령\n');
  await act(async () => { dispatch(); });
  expect(test.result.current.text).toBe('기존 명령\n' + selected.text);
});

it('ignores empty or missing text and a source pane that no longer exists', async () => {
  const test = setup('초안', { isSourceAvailable: vi.fn(() => false) });
  await act(async () => { dispatch(null); dispatch({ text: '  ' }); dispatch(); });
  expect(test.onActivateSource).not.toHaveBeenCalled();
  expect(test.result.current).toEqual({ text: '초안', open: false });
});

it('stops listening after unmount', async () => {
  const test = setup();
  await act(async () => { dispatch(); });
  expect(test.result.current.open).toBe(true);
  test.unmount();
  await act(async () => { dispatch(); });
  expect(test.onActivateSource).toHaveBeenCalledOnce();
});
