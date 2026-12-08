import { useMemo, useState } from 'react';
import { RefreshCw, Activity, Hand, Moon, CircleHelp } from 'lucide-react';
import { tokens } from '../../styles/tokens';
import { dashboardCardStyle } from '../../styles/dashboardCard';
import FleetBoard, { stateColor } from './FleetBoard';
import MachineCard from './MachineCard';
import MachineInfo from './MachineInfo';
import useSystemStats from '../terminalheader/info/useSystemStats';

const { color, font, fontSize, fontWeight, space, radius } = tokens;

const machineOf = (target) => (target.kind === 'host' ? target.hostId : 'local');

const stateOf = (target) => {
  if (target.statusGone || target.statusUnknown) return 'unknown';
  return target.status || 'idle';
};

/** Counts for the summary row. Unknown stays its own bucket — it is not idle. */
export const countStates = (targets) => targets.reduce((acc, target) => {
  const state = stateOf(target);
  return { ...acc, [state]: (acc[state] || 0) + 1 };
}, { working: 0, permission: 0, idle: 0, unknown: 0 });

const SUMMARY = [
  ['working', 'fleetWorking', Activity],
  ['permission', 'fleetPermission', Hand],
  ['idle', 'fleetIdle', Moon],
  ['unknown', 'fleetUnknown', CircleHelp],
];

/**
 * One screen for "what is going on right now": how many panes want attention, how every
 * machine is holding up, and which pane is doing what. Pressing a machine narrows the
 * list to it; for this server it also opens the detail (specs, load, top processes).
 *
 * Everything here is read when the tab opens and when ↻ is pressed. No timers.
 */
export default function MonitorView({ fleet, hosts = [], isVisible = true, narrow = false, onOpen, t }) {
  const label = (key, fallback) => t?.(key) || fallback;
  const [selected, setSelected] = useState(null);
  const local = useSystemStats(isVisible && selected === 'local');
  const counts = useMemo(() => countStates(fleet.targets), [fleet.targets]);
  const hostName = (id) => (id === 'local' ? label('thisMachine', 'This machine') : hosts.find((h) => h.id === id)?.name || id);
  const targets = selected ? fleet.targets.filter((target) => machineOf(target) === selected) : fleet.targets;
  const refreshing = fleet.loading || local.refreshing;
  const refresh = () => {
    fleet.refresh();
    if (selected === 'local') local.refresh();
  };

  return (
    <div style={S.root}>
      <div style={S.toolbar}>
        <span style={S.hint}>{label('monitorHint', 'Press a machine to see only its panes.')}</span>
        <button type="button" style={S.refresh} onClick={refresh} disabled={refreshing}
          title={label('refresh', 'Refresh')} aria-label={label('refresh', 'Refresh')}>
          <RefreshCw size={13} strokeWidth={2} className={refreshing ? 'dc-spin' : undefined} />
        </button>
      </div>

      <div style={S.summary}>
        {SUMMARY.map(([state, key, Icon]) => (
          <div key={state} style={S.stat}>
            <span aria-hidden="true" style={S.statMark}><Icon size={44} strokeWidth={1.4} /></span>
            <span style={S.statKey}>{label(key, state)}</span>
            <span style={{ ...S.statValue, color: counts[state] && state !== 'idle' && state !== 'unknown' ? stateColor(state) : color.text }}>
              {counts[state]}
            </span>
          </div>
        ))}
      </div>

      {fleet.machines.length > 0 && (
        <div style={narrow ? S.machinesNarrow : S.machines}>
          {fleet.machines.map((machine) => (
            <MachineCard
              key={machine.id}
              machine={machine}
              isLocal={machine.id === 'local'}
              name={hostName(machine.id)}
              selected={selected === machine.id}
              onSelect={() => setSelected((current) => (current === machine.id ? null : machine.id))}
              t={t}
            />
          ))}
        </div>
      )}

      <FleetBoard
        targets={targets}
        machines={fleet.machines}
        hosts={hosts}
        loading={fleet.loading}
        error={fleet.error}
        onOpen={onOpen}
        showMachines={false}
        narrow={narrow}
        heading={selected ? `${hostName(selected)} · ${label('fleetPanes', 'panes')}` : null}
        t={t}
      />

      {/* After the list: the panes are what you came for, the detail is what you read next. */}
      {selected === 'local' && <MachineInfo stats={local.stats} error={local.error} t={t} />}
    </div>
  );
}

const S = {
  root: { display: 'flex', flexDirection: 'column', gap: space['3'], minWidth: 0 },
  toolbar: { display: 'flex', alignItems: 'center', gap: space['2'], minHeight: '28px' },
  hint: { flex: 1, minWidth: 0, fontSize: fontSize['11'], color: color.muted },
  refresh: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    width: '30px', height: '30px', padding: 0, flexShrink: 0,
    background: 'transparent', border: `1px solid ${color.border}`, borderRadius: radius.sm,
    color: color.subtext, cursor: 'pointer',
  },
  /* Four counts: a row on a desktop, two by two on a phone. */
  summary: { display: 'grid', gap: space['2'], gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 130px), 1fr))' },
  stat: {
    ...dashboardCardStyle({ padding: `${space['2']} ${space['3']}` }),
    position: 'relative', overflow: 'hidden', display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0,
  },
  statMark: { position: 'absolute', right: '-8px', bottom: '-10px', color: color.text, opacity: 0.07, display: 'flex', pointerEvents: 'none' },
  statKey: { fontSize: fontSize['11'], color: color.subtext },
  statValue: { fontFamily: font.sans, fontSize: fontSize['20'], fontWeight: fontWeight.semibold, fontVariantNumeric: 'tabular-nums', lineHeight: 1.2 },
  machines: { display: 'grid', gap: space['2'], gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' },
  /* On a phone the cards scroll sideways instead of stacking a screen of them above the list. */
  machinesNarrow: {
    display: 'grid', gap: space['2'], gridAutoFlow: 'column', gridAutoColumns: 'minmax(220px, 78%)',
    overflowX: 'auto', scrollSnapType: 'x mandatory', paddingBottom: '2px', scrollbarWidth: 'none',
  },
};
