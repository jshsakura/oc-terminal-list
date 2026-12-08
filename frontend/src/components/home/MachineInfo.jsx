import { Cpu, MemoryStick, HardDrive, Network, RefreshCw, Server } from 'lucide-react';
import useSystemStats from '../terminalheader/info/useSystemStats';
import { tokens } from '../../styles/tokens';
import { dashboardCardStyle } from '../../styles/dashboardCard';
import { segmentedItemStyle } from '../../styles/segmented';
import { TileRow } from '../llm/LlmTiles';
import { formatBytes, formatRate, formatUptime } from '../terminalheader/info/infoFormat';
import { SkeletonBlock } from '../common/SkeletonRow';
import { en } from '../../i18n/locales/en';

const { color, font, fontSize, fontWeight, space } = tokens;
const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const bytes = value => valid(value) ? formatBytes(value) : '—';
const rate = value => valid(value) ? formatRate(value) : '—';
const percent = value => valid(value) ? `${value.toFixed(1)}%` : '—';
const defaultTranslate = key => en[key] || key;

function DetailGrid({ rows }) {
  return (
    <dl style={S.specGrid}>
      {rows.map(([label, value]) => <div key={label} style={S.spec}><dt style={S.note}>{label}</dt><dd style={S.specValue}>{value}</dd></div>)}
    </dl>
  );
}

function ProcessTable({ processes, t }) {
  if (!processes?.length) return <p style={S.note}>{t('machineNoProcesses')}</p>;
  return (
    <table style={S.table}>
      <thead><tr>{[t('machineProcess'), 'CPU', t('infoMemory')].map(label => <th key={label} style={S.th}>{label}</th>)}</tr></thead>
      <tbody>{processes.slice(0, 10).map(process => (
        <tr key={process.pid}>
          <td style={S.td}><span style={S.processName}>{process.name || '—'}</span><span style={S.note}>PID {process.pid}</span></td>
          <td style={S.td}>{percent(process.cpu_percent)}</td>
          <td style={S.td}>{bytes(process.rss_bytes)}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

/* A snapshot, like the pane info panel: read once when the tab opens, then only when the
   refresh button is pressed. No timer, so an open home costs nothing while it sits there. */
export default function MachineInfo({ isVisible = true, t = defaultTranslate }) {
  const { stats, error, refreshing, refresh } = useSystemStats(isVisible);
  const tiles = stats ? [
    { key: 'CPU', icon: Cpu, value: percent(stats.cpu), note: `${t('machineCores')}: ${stats.cpu_count ?? '—'}` },
    { key: t('infoMemory'), icon: MemoryStick, value: percent(stats.ram), note: `${bytes(stats.mem_used)} / ${bytes(stats.mem_total)}` },
    { key: t('infoDisk'), icon: HardDrive, value: percent(stats.disk), note: `${bytes(stats.disk_used)} / ${bytes(stats.disk_total)}` },
    { key: t('machineReceive'), icon: Network, value: rate(stats.net_rx_rate), note: `${t('machineSend')}: ${rate(stats.net_tx_rate)}` },
  ] : [];
  const specifications = [
    [t('machineHostname'), stats?.hostname || '—'],
    [t('machineCpuModel'), stats?.cpu_model || '—'],
    [t('machineCores'), valid(stats?.cpu_count) ? String(stats.cpu_count) : '—'],
    [t('machineMemoryCapacity'), bytes(stats?.mem_total)],
    [t('machineDiskCapacity'), bytes(stats?.disk_total)],
    [t('machineDiskPath'), stats?.disk_path || '—'],
  ];
  const details = stats ? [
    [t('infoUptime'), formatUptime(stats.uptime, t)],
    [t('machineLoadAverage'), Array.isArray(stats.load_avg) ? stats.load_avg.map(value => valid(value) ? value.toFixed(2) : '—').join(' / ') : '—'],
    [t('machineMemoryAvailable'), bytes(stats.mem_available)],
    [t('machineDiskFree'), bytes(stats.disk_free)],
    [t('machineSwap'), stats.swap_total === 0 ? t('machineNotConfigured') : `${bytes(stats.swap_used)} / ${bytes(stats.swap_total)}`],
  ] : [];

  return (
    <div style={S.root}>
      <section style={S.card} aria-label={t('machineSpecs')}>
        <div style={S.heading}>
          <h3 style={S.title}><Server size={15} />{t('machineSpecs')}</h3>
          <button type="button" style={S.button} onClick={refresh} disabled={refreshing} aria-label={t('refresh')} title={t('refresh')}>
            <RefreshCw size={14} className={refreshing ? 'dc-spin' : undefined} />
          </button>
        </div>
        <p style={S.note}>{t('machineScope')}</p>
        {!stats && !error ? <SkeletonBlock rows={4} rowHeight="18px" widths={['70%', '90%', '60%', '70%']} /> : <DetailGrid rows={specifications} />}
      </section>
      {error && <div role="alert" style={{ ...S.card, color: color.danger, fontSize: fontSize['12'] }}>{stats ? t('machineStaleError') : t('machineLoadError')}</div>}
      {stats && (
        <>
          <TileRow tiles={tiles} />
          <section style={S.card}>
            <h3 style={S.title}>{t('machineSystemDetails')}</h3>
            <DetailGrid rows={details} />
          </section>
          <section style={S.card}>
            <h3 style={S.title}>{t('machineProcesses')}</h3>
            <p style={S.note}>{t('machineProcessHint')}</p>
            <ProcessTable processes={stats.top_processes} t={t} />
          </section>
        </>
      )}
    </div>
  );
}

const S = {
  root: { display: 'flex', flexDirection: 'column', gap: space['3'], minWidth: 0 },
  card: { ...dashboardCardStyle(), minWidth: 0 },
  heading: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space['2'], flexWrap: 'wrap' },
  title: { display: 'flex', alignItems: 'center', gap: space['2'], margin: 0, fontSize: fontSize['12'], fontWeight: fontWeight.semibold, color: color.text },
  note: { margin: 0, fontSize: fontSize['11'], lineHeight: 1.6, color: color.subtext },
  specGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: space['3'], margin: `${space['3']} 0 0` },
  spec: { minWidth: 0 },
  specValue: { margin: 0, color: color.text, fontSize: fontSize['12'], lineHeight: 1.6, overflowWrap: 'anywhere' },
  button: { ...segmentedItemStyle(), minWidth: 40, minHeight: 40, flexShrink: 0 },
  table: { width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse', marginTop: space['3'], fontFamily: font.mono, fontSize: fontSize['11'], color: color.text },
  th: { padding: `${space['2']} ${space['1']}`, textAlign: 'left', color: color.subtext, fontWeight: fontWeight.medium, borderBottom: `1px solid ${color.border}` },
  td: { padding: `${space['2']} ${space['1']}`, borderBottom: `1px solid ${color.border}`, verticalAlign: 'top', overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' },
  processName: { display: 'block', overflowWrap: 'anywhere', marginBottom: space['1'] },
};
