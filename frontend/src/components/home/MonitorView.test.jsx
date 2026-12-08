import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import MonitorView, { countStates } from './MonitorView';
import { ko } from '../../i18n/locales/ko';

const stats = vi.hoisted(() => ({ calls: [], value: { stats: { hostname: 'box', cpu_model: 'Test CPU' }, error: false, refreshing: false, refresh: () => {} } }));
vi.mock('../terminalheader/info/useSystemStats', () => ({ default: (enabled) => { stats.calls.push(enabled); return stats.value; } }));

const t = key => ko[key] || key;
const pane = (over) => ({ addr: '1.1', tabIndex: 1, paneIndex: 1, kind: 'local', status: 'idle', title: 'pane', ...over });
const fleet = (over = {}) => ({
  targets: [
    pane({ addr: '1.1', status: 'working', title: 'local build' }),
    pane({ addr: '2.1', tabIndex: 2, kind: 'host', hostId: 'h1', status: 'permission', title: 'remote ask' }),
    pane({ addr: '3.1', tabIndex: 3, kind: 'host', hostId: 'h1', statusUnknown: true, status: null, title: 'remote quiet' }),
  ],
  machines: [
    { id: 'local', reachable: true, paneCount: 1, memUsed: 1, memTotal: 4 },
    { id: 'h1', reachable: true, paneCount: 2, memUsed: 3, memTotal: 4 },
  ],
  loading: false, error: null, refresh: vi.fn(), ...over,
});

describe('MonitorView', () => {
  it('counts unknown panes apart from idle ones', () => {
    expect(countStates(fleet().targets)).toEqual({ working: 1, permission: 1, idle: 0, unknown: 1 });
  });

  it('narrows the list to a pressed machine and opens this server detail only for it', () => {
    render(<MonitorView fleet={fleet()} hosts={[{ id: 'h1', name: 'rpi' }]} t={t} />);
    expect(screen.getByText('local build')).toBeInTheDocument();
    expect(screen.queryByText('Test CPU')).toBeNull();
    expect(stats.calls.at(-1)).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /^rpi/ }));
    expect(screen.queryByText('local build')).toBeNull();
    expect(screen.getByText('remote ask')).toBeInTheDocument();
    expect(screen.queryByText('Test CPU')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${ko.thisMachine}`) }));
    expect(screen.getByText('Test CPU')).toBeInTheDocument();
    expect(stats.calls.at(-1)).toBe(true);
    expect(screen.queryByText('remote ask')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${ko.thisMachine}`) }));
    expect(screen.getByText('remote ask')).toBeInTheDocument();
  });

  it('refreshes the fleet on demand', () => {
    const value = fleet();
    render(<MonitorView fleet={value} t={t} />);
    fireEvent.click(screen.getAllByRole('button', { name: ko.refresh })[0]);
    expect(value.refresh).toHaveBeenCalledOnce();
  });

  it('stacks each pane into two lines on a phone', () => {
    render(<MonitorView fleet={fleet()} narrow t={t} />);
    const row = screen.getByText('local build').closest('button');
    expect(row).toHaveStyle({ flexDirection: 'column' });
    expect(within(row).getByText(ko.fleetWorking)).toBeInTheDocument();
  });
});
