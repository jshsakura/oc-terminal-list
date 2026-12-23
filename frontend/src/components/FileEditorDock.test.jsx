import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import FileEditorDock from './FileEditorDock';

const renderDock = (isShown) => (
  <FileEditorDock isShown={isShown} height={240}>
    <audio data-testid="player" />
  </FileEditorDock>
);

describe('FileEditorDock', () => {
  it('keeps the same player element when hidden so playback is not cut off', () => {
    const { getByTestId, rerender } = render(renderDock(true));
    const playerBefore = getByTestId('player');

    rerender(renderDock(false));

    expect(getByTestId('player') === playerBefore).toBe(true);
  });

  it('blocks input and hides itself while another view is in front', () => {
    const { container } = render(renderDock(false));
    const dock = container.firstChild;

    expect(dock.hasAttribute('inert')).toBe(true);
    expect(dock.style.visibility).toBe('hidden');
  });

  it('takes the editor height and accepts input while shown', () => {
    const { container } = render(renderDock(true));
    const dock = container.firstChild;

    expect(dock.hasAttribute('inert')).toBe(false);
    expect(dock.style.visibility).toBe('visible');
    expect(dock.style.height).toBe('240px');
  });
});
