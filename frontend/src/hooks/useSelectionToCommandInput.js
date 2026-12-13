import { useEffect } from 'react';
import useEvent from './useEvent';

export const SELECTION_TO_COMMAND_INPUT_EVENT = 'iterm:selection-to-command-input';

export default function useSelectionToCommandInput({ isSourceAvailable, onActivateSource, setCommandText, setCommandInputOpen }) {
  const receiveSelection = useEvent((event) => {
    const detail = event.detail;
    if (typeof detail?.text !== 'string' || !detail.text.trim() || !isSourceAvailable(detail)) {
      return;
    }
    onActivateSource(detail);
    setCommandText(previous => previous
      ? `${previous}${previous.endsWith('\n') ? '' : '\n'}${detail.text}` : detail.text);
    setCommandInputOpen(true);
  });
  useEffect(() => {
    window.addEventListener(SELECTION_TO_COMMAND_INPUT_EVENT, receiveSelection);
    return () => {
      window.removeEventListener(SELECTION_TO_COMMAND_INPUT_EVENT, receiveSelection);
    };
  }, [receiveSelection]);
}
