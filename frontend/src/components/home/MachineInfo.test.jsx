import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import MachineInfo from './MachineInfo';
import { ko } from '../../i18n/locales/ko';

const state = vi.hoisted(() => ({ stats: null, error: false, refreshing: false, refresh: vi.fn() }));
const hook = vi.hoisted(() => vi.fn());
vi.mock('../terminalheader/info/useSystemStats', () => ({ default: (...args) => { hook(...args); return state; } }));
const t = key => ko[key] || key;
const sample = {
  hostname: 'test-server', cpu_model: 'Test CPU', cpu_count: 8,
  cpu: 24, ram: 60, disk: 40, mem_total: 16 * 1024 ** 3, mem_used: 9 * 1024 ** 3,
  mem_available: 7 * 1024 ** 3, disk_total: 100 * 1024 ** 3, disk_used: 40 * 1024 ** 3,
  disk_free: 60 * 1024 ** 3, disk_path: '/workspace', swap_total: 0,
  net_rx_rate: 2048, net_tx_rate: 1024, uptime: 172800, load_avg: [1, 2, 3],
  top_processes: [{ pid: 12, name: 'python', cpu_percent: 150, rss_bytes: 1024 ** 3, cmd: 'private-command-argument' }],
};

beforeEach(() => {
  Object.assign(state, { stats: sample, error: false, refreshing: false });
  hook.mockClear(); state.refresh.mockClear();
});

describe('MachineInfo', () => {
  it('shows one snapshot and reads again only on refresh', () => {
    render(<MachineInfo t={t} />);
    expect(hook).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getByText('Test CPU')).toBeInTheDocument();
    expect(screen.getByText('16 GB')).toBeInTheDocument();
    expect(screen.getByText('24.0%')).toBeInTheDocument();
    expect(screen.getByText('python')).toBeInTheDocument();
    expect(screen.queryByText('private-command-argument')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '새로고침' }));
    expect(state.refresh).toHaveBeenCalledOnce();
  });

  it('does not read while the home is hidden', () => {
    render(<MachineInfo t={t} isVisible={false} />);
    expect(hook).toHaveBeenLastCalledWith(false);
  });

  it('keeps errors visible and keeps the last snapshot', () => {
    Object.assign(state, { stats: null, error: true });
    const { rerender } = render(<MachineInfo t={t} />);
    expect(screen.getByRole('alert')).toHaveTextContent('불러오지 못했습니다');
    Object.assign(state, { stats: sample, error: true });
    rerender(<MachineInfo t={t} />);
    expect(screen.getByRole('alert')).toHaveTextContent('갱신하지 못했습니다');
    expect(screen.getByText('Test CPU')).toBeInTheDocument();
  });

  it('supports a missing translator and missing metrics', () => {
    state.stats = { hostname: 'partial' };
    render(<MachineInfo />);
    expect(screen.getByText('partial')).toBeInTheDocument();
    expect(screen.queryByText(/NaN|undefined/)).not.toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });
});
