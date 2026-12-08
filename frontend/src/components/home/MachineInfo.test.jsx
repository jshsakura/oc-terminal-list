import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import MachineInfo from './MachineInfo';
import { ko } from '../../i18n/locales/ko';

const t = key => ko[key] || key;
const sample = {
  hostname: 'test-server', cpu_model: 'Test CPU', cpu_count: 8,
  cpu: 24, ram: 60, disk: 40, mem_total: 16 * 1024 ** 3, mem_used: 9 * 1024 ** 3,
  mem_available: 7 * 1024 ** 3, disk_total: 100 * 1024 ** 3, disk_used: 40 * 1024 ** 3,
  disk_free: 60 * 1024 ** 3, disk_path: '/workspace', swap_total: 0,
  net_rx_rate: 2048, net_tx_rate: 1024, uptime: 172800, load_avg: [1, 2, 3],
  top_processes: [{ pid: 12, name: 'python', cpu_percent: 150, rss_bytes: 1024 ** 3, cmd: 'private-command-argument' }],
};

describe('MachineInfo', () => {
  it('shows specs, status and top processes without the command line', () => {
    render(<MachineInfo stats={sample} t={t} />);
    expect(screen.getByText('Test CPU')).toBeInTheDocument();
    expect(screen.getByText('16 GB')).toBeInTheDocument();
    expect(screen.getByText('1.00 / 2.00 / 3.00')).toBeInTheDocument();
    expect(screen.getByText('python')).toBeInTheDocument();
    expect(screen.queryByText('private-command-argument')).not.toBeInTheDocument();
  });

  it('says it could not load instead of drawing an empty panel', () => {
    render(<MachineInfo stats={null} error t={t} />);
    expect(screen.getByRole('alert')).toHaveTextContent('불러오지 못했습니다');
  });

  it('keeps the last snapshot when a refresh fails', () => {
    render(<MachineInfo stats={sample} error t={t} />);
    expect(screen.getByRole('alert')).toHaveTextContent('갱신하지 못했습니다');
    expect(screen.getByText('Test CPU')).toBeInTheDocument();
  });

  it('supports a missing translator and missing metrics', () => {
    render(<MachineInfo stats={{ hostname: 'partial' }} />);
    expect(screen.getByText('partial')).toBeInTheDocument();
    expect(screen.queryByText(/NaN|undefined/)).not.toBeInTheDocument();
  });
});
