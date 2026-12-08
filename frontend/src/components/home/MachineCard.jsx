import { memo } from 'react';
import { Server, Monitor, CloudOff } from 'lucide-react';
import { tokens } from '../../styles/tokens';
import { dashboardCardStyle } from '../../styles/dashboardCard';

const { color, font, fontSize, fontWeight, space } = tokens;

/**
 * One machine: how loaded it is and how long it has been up.
 *
 * The board used to be rows of bare text, which answered "what is running" but not the
 * question you ask right after — *is that box actually healthy?* Both figures ride the
 * same SSH round trip the pane statuses already cost, so the answer is free.
 *
 * ⚠️ A machine we could not reach draws **no figures at all**. Rendering 0% for a host
 * that never answered is the same lie as drawing an unknown pane as idle: it turns a
 * network problem into a confident measurement.
 */

const RADIUS = 15;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** ≥90% is worth noticing, ≥75% is worth a glance — below that it is just a number. */
export const memoryTone = (ratio) => {
  if (ratio >= 0.9) return color.danger;
  if (ratio >= 0.75) return color.warning || color.accent;
  return color.accent;
};

/** "3일" / "5시간" / "12분" — 하루를 넘기면 시간 단위는 노이즈다. */
export const formatUptime = (seconds, t) => {
  if (!seconds || seconds < 0) return null;
  const days = Math.floor(seconds / 86400);
  if (days >= 1) return `${days}${t?.('unitDay') || 'd'}`;
  const hours = Math.floor(seconds / 3600);
  if (hours >= 1) return `${hours}${t?.('unitHour') || 'h'}`;
  return `${Math.max(1, Math.floor(seconds / 60))}${t?.('unitMinute') || 'm'}`;
};

export const formatBytes = (bytes) => {
  if (!bytes && bytes !== 0) return null;
  const gb = bytes / 1024 ** 3;
  if (gb >= 10) return `${Math.round(gb)}G`;
  if (gb >= 1) return `${gb.toFixed(1)}G`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))}M`;
};

/** One labelled bar. A bar compares at a glance in a grid of cards where donuts did not. */
const Meter = ({ label, ratio, value }) => {
  const clamped = Math.max(0, Math.min(1, ratio));
  const tone = memoryTone(clamped);
  return (
    <div style={S.meter}>
      <div style={S.meterHead}>
        <span style={S.meterLabel}>{label}</span>
        <span style={{ ...S.meterValue, color: clamped >= 0.75 ? tone : color.text }}>{value}</span>
      </div>
      <div role="meter" aria-label={label} aria-valuenow={Math.round(clamped * 100)} aria-valuemin={0} aria-valuemax={100} style={S.track}>
        <div style={{ ...S.fill, width: `${clamped * 100}%`, background: tone }} />
      </div>
    </div>
  );
};

const ratioOf = (used, total) => (total > 0 && used != null ? used / total : null);

/**
 * Pressing a card picks that machine: the pane list narrows to it and its detail opens.
 * Pressing it again goes back to every machine.
 */
const MachineCard = ({ machine, name, isLocal = false, selected = false, onSelect = null, t = null }) => {
  const label = (key, fallback) => t?.(key) || fallback;
  const reachable = !!machine?.reachable;
  const memory = ratioOf(machine?.memUsed, machine?.memTotal);
  const swap = machine?.swapTotal > 0 ? ratioOf(machine.swapUsed, machine.swapTotal) : null;
  const cpu = typeof machine?.cpuPercent === 'number' ? machine.cpuPercent / 100 : null;
  const uptime = formatUptime(machine?.uptimeSeconds, t);
  const Icon = isLocal ? Monitor : Server;
  const Tag = onSelect ? 'button' : 'div';

  return (
    <Tag
      {...(onSelect ? { type: 'button', onClick: onSelect, 'aria-pressed': selected } : {})}
      style={{ ...dashboardCardStyle({ padding: space['3'] }), ...S.card, ...(selected ? S.selected : null) }}
    >
      <div style={S.head}>
        <span style={S.tile}><Icon size={13} strokeWidth={2} /></span>
        <span style={S.name}>{name}</span>
        {reachable ? (
          <span style={S.badge}>{machine?.paneCount ?? 0} {label('fleetPanes', 'panes')}</span>
        ) : (
          <span style={S.offline}>
            <CloudOff size={11} strokeWidth={2} />
            {label('fleetUnreachable', 'unreachable')}
          </span>
        )}
      </div>

      {!reachable && (
        <p style={S.unreachable}>
          {label('monitorUnreachableNote', 'No answer, so no figures are shown.')}
          {machine?.paneCount ? ` · ${machine.paneCount} ${label('fleetPanes', 'panes')}` : ''}
        </p>
      )}

      {/* No figures for a machine that did not answer — see the file comment. */}
      {reachable && (
        <div style={S.meters}>
          {cpu !== null && <Meter label="CPU" ratio={cpu} value={`${Math.round(cpu * 100)}%`} />}
          {memory !== null && (
            <Meter label={label('infoMemory', 'Memory')} ratio={memory}
              value={`${formatBytes(machine.memUsed)} / ${formatBytes(machine.memTotal)}`} />
          )}
          {swap !== null && (
            <Meter label={label('machineSwapShort', 'Swap')} ratio={swap}
              value={`${formatBytes(machine.swapUsed)} / ${formatBytes(machine.swapTotal)}`} />
          )}
        </div>
      )}

      {reachable && (uptime || machine?.cpus) && (
        <div style={S.facts}>
          {uptime && <span>{label('fleetUptime', 'up')} {uptime}</span>}
          {machine?.cpus ? <span>{machine.cpus} {label('machineCoresShort', 'cores')}</span> : null}
        </div>
      )}
    </Tag>
  );
};

const S = {
  card: {
    display: 'flex', flexDirection: 'column', gap: space['2'], minWidth: 0,
    width: '100%', textAlign: 'left', font: 'inherit', color: color.text, boxSizing: 'border-box',
    transition: 'border-color 120ms, box-shadow 120ms',
  },
  selected: {
    borderColor: color.accent,
    boxShadow: `0 0 0 1px ${color.accent}, 0 2px 10px color-mix(in srgb, ${color.accent} 18%, transparent)`,
  },
  head: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
  tile: {
    width: '22px', height: '22px', flexShrink: 0,
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    borderRadius: '5px', color: color.subtext,
    background: `color-mix(in srgb, ${color.text} 7%, transparent)`,
    border: `1px solid ${color.border}`, boxSizing: 'border-box',
  },
  name: {
    flex: 1, fontSize: fontSize['12'], fontWeight: fontWeight.semibold, color: color.text,
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0,
  },
  badge: {
    flexShrink: 0, fontFamily: font.mono, fontSize: fontSize['10'], color: color.subtext,
    padding: '1px 6px', borderRadius: '999px', background: `color-mix(in srgb, ${color.text} 7%, transparent)`,
  },
  offline: {
    marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '4px',
    fontSize: fontSize['10'], color: color.faint, whiteSpace: 'nowrap',
  },
  unreachable: { margin: 0, fontSize: fontSize['11'], lineHeight: 1.5, color: color.muted },
  meters: { display: 'flex', flexDirection: 'column', gap: space['1.5'] },
  meter: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
  meterHead: { display: 'flex', justifyContent: 'space-between', gap: space['2'], fontSize: fontSize['10'] },
  meterLabel: { color: color.subtext },
  meterValue: { fontFamily: font.mono, whiteSpace: 'nowrap' },
  track: {
    height: '5px', borderRadius: '999px', overflow: 'hidden',
    background: `color-mix(in srgb, ${color.text} 10%, transparent)`,
  },
  fill: { height: '100%', borderRadius: '999px' },
  facts: { display: 'flex', gap: space['3'], flexWrap: 'wrap', fontFamily: font.mono, fontSize: fontSize['10'], color: color.muted },
};

export default memo(MachineCard);
