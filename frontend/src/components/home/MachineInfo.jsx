import { Server, Activity, ListOrdered } from 'lucide-react';
import { tokens } from '../../styles/tokens';
import { dashboardCardStyle } from '../../styles/dashboardCard';
import { formatBytes, formatRate, formatUptime } from '../terminalheader/info/infoFormat';
import { SkeletonBlock } from '../common/SkeletonRow';
import { en } from '../../i18n/locales/en';

const { color, font, fontSize, fontWeight, space } = tokens;
const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const bytes = value => valid(value) ? formatBytes(value) : '—';
const rate = value => valid(value) ? formatRate(value) : '—';
const percent = value => valid(value) ? `${value.toFixed(1)}%` : '—';
const defaultTranslate = key => en[key] || key;

function Section({ icon: Icon, title, children }) {
  return (
    <section style={S.card} aria-label={title}>
      <h3 style={S.title}><Icon size={14} />{title}</h3>
      {children}
    </section>
  );
}

function DetailGrid({ rows }) {
  return (
    <dl style={S.grid}>
      {rows.map(([label, value]) => <div key={label} style={S.item}><dt style={S.note}>{label}</dt><dd style={S.value}>{value}</dd></div>)}
    </dl>
  );
}

function ProcessTable({ processes, t }) {
  if (!processes?.length) return <p style={S.note}>{t('machineNoProcesses')}</p>;
  return (
    <table style={S.table}>
      <colgroup><col style={{ width: '60%' }} /><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /></colgroup>
      <thead><tr>{[t('machineProcess'), 'CPU', t('infoMemory')].map(label => <th key={label} style={S.th}>{label}</th>)}</tr></thead>
      <tbody>{processes.slice(0, 8).map(process => (
        <tr key={process.pid}>
          <td style={S.td}><span style={S.processName}>{process.name || '—'}</span><span style={S.note}>PID {process.pid}</span></td>
          <td style={S.td}>{percent(process.cpu_percent)}</td>
          <td style={S.td}>{bytes(process.rss_bytes)}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

/* Detail of this server, opened by pressing its card in the Monitor view. The card above
   already shows CPU, memory and swap, so this holds what the card has no room for. */
export default function MachineInfo({ stats, error = false, t = defaultTranslate }) {
  if (!stats && !error) {
    return <div style={S.card}><SkeletonBlock rows={4} rowHeight="16px" widths={['70%', '90%', '60%', '70%']} /></div>;
  }
  if (!stats) {
    return <div role="alert" style={{ ...S.card, color: color.danger, fontSize: fontSize['12'] }}>{t('machineLoadError')}</div>;
  }
  const specifications = [
    [t('machineHostname'), stats.hostname || '—'],
    [t('machineCpuModel'), stats.cpu_model || '—'],
    [t('machineCores'), valid(stats.cpu_count) ? String(stats.cpu_count) : '—'],
    [t('machineMemoryCapacity'), bytes(stats.mem_total)],
    [t('machineDiskPath'), stats.disk_path || '—'],
  ];
  const status = [
    [t('infoUptime'), formatUptime(stats.uptime, t)],
    [t('machineLoadAverage'), Array.isArray(stats.load_avg) ? stats.load_avg.map(value => valid(value) ? value.toFixed(2) : '—').join(' / ') : '—'],
    [t('machineMemoryAvailable'), bytes(stats.mem_available)],
    [t('infoDisk'), `${bytes(stats.disk_used)} / ${bytes(stats.disk_total)} (${percent(stats.disk)})`],
    [t('machineReceive'), rate(stats.net_rx_rate)],
    [t('machineSend'), rate(stats.net_tx_rate)],
  ];
  return (
    <div style={S.root}>
      {error && <div role="alert" style={{ ...S.card, color: color.danger, fontSize: fontSize['12'] }}>{t('machineStaleError')}</div>}
      <div style={S.pair}>
        <Section icon={Server} title={t('machineSpecs')}><DetailGrid rows={specifications} /></Section>
        <Section icon={Activity} title={t('machineSystemDetails')}><DetailGrid rows={status} /></Section>
      </div>
      <Section icon={ListOrdered} title={t('machineProcesses')}>
        <p style={S.note}>{t('machineProcessHint')}</p>
        <ProcessTable processes={stats.top_processes} t={t} />
      </Section>
    </div>
  );
}

const S = {
  root: { display: 'flex', flexDirection: 'column', gap: space['3'], minWidth: 0 },
  pair: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))', gap: space['3'] },
  card: { ...dashboardCardStyle(), minWidth: 0, display: 'flex', flexDirection: 'column', gap: space['2'] },
  title: { display: 'flex', alignItems: 'center', gap: space['2'], margin: 0, fontSize: fontSize['12'], fontWeight: fontWeight.semibold, color: color.text },
  note: { margin: 0, fontSize: fontSize['11'], lineHeight: 1.5, color: color.subtext },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 140px), 1fr))', gap: space['2'], margin: 0 },
  item: { minWidth: 0 },
  value: { margin: 0, color: color.text, fontFamily: font.mono, fontSize: fontSize['12'], lineHeight: 1.5, overflowWrap: 'anywhere' },
  table: { width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse', fontFamily: font.mono, fontSize: fontSize['11'], color: color.text },
  th: { padding: `${space['1.5']} ${space['1']}`, textAlign: 'left', color: color.subtext, fontWeight: fontWeight.medium, borderBottom: `1px solid ${color.border}` },
  td: { padding: `${space['1.5']} ${space['1']}`, borderBottom: `1px solid ${color.border}`, verticalAlign: 'top', overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' },
  processName: { display: 'block', overflowWrap: 'anywhere' },
};
