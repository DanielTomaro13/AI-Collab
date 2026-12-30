import { useState, type PointerEvent } from 'react';
import { entriesOf, inOrder, valuesOf, type ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { WorkloadOverview } from '../../shared/workload.js';
import { agentKey } from '../lib/format.js';
import { cssVars, dayAxis, formatDay, formatSpan, keepUnits } from '../lib/work.js';
import { ChevronIcon } from './Icons.js';

type Day = WorkloadOverview['days'][number];

const totalOf = (day: Day) => valuesOf(day.workingMs).reduce((n, ms) => n + ms, 0);

/** Who worked on these days. */
const agentsIn = (days: Day[]): ProviderId[] =>
  inOrder(days.flatMap((day) => entriesOf(day.workingMs).filter(([, ms]) => ms > 0).map(([id]) => id)));

function describeDay(day: Day): string {
  const parts = agentsIn([day]).map((id) => `${agentName(id)} ${formatSpan(day.workingMs[id]!)}`);
  return parts.length > 0 ? parts.join(', ') : 'Nobody worked';
}

/** Working time per day, one column a day with a piece for each agent. */
export function WorkDays({ days }: { days: Day[] }) {
  const [picked, setPicked] = useState<number | null>(null);
  const longest = Math.max(...days.map(totalOf));
  if (longest === 0) return null;
  const at = Math.min(picked ?? days.length - 1, days.length - 1);
  const day = days[at]!;
  const lines = dayAxis(longest);
  const top = lines.at(-1)!;
  const agents = agentsIn(days);

  const pick = (e: PointerEvent<HTMLElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    const index = Math.floor(((e.clientX - left) / width) * days.length);
    setPicked(Math.min(days.length - 1, Math.max(0, index)));
  };

  return (
    <section className="work-days" aria-label="Working time per day">
      <h4 className="work-heading">Per day</h4>
      <p className="work-readout">
        <strong>
          {at === days.length - 1 ? 'Today' : formatDay(day.day)}: {formatSpan(totalOf(day))}
        </strong>
        <span>{keepUnits(describeDay(day))}</span>
      </p>
      <input
        type="range"
        className="sr-only work-day-input"
        aria-label="Day"
        aria-valuetext={`${formatDay(day.day)}: ${describeDay(day)}`}
        min={0}
        max={days.length - 1}
        value={at}
        onChange={(e) => setPicked(Number(e.target.value))}
      />
      <div className="work-days-chart" aria-hidden="true">
        <div className="work-days-scale">
          {lines.map((ms) => (
            <span key={ms}>{ms === 0 ? '0' : formatSpan(ms)}</span>
          ))}
        </div>
        <div
          className="work-days-plot"
          onPointerDown={pick}
          onPointerMove={(e) => (e.pointerType === 'mouse' || e.buttons > 0) && pick(e)}
        >
          {lines.map((ms) => (
            <span key={ms} className="work-days-line" style={cssVars({ at: ms / top })} />
          ))}
          {days.map((d, i) => (
            <span key={d.day} className={i === at ? 'work-day picked' : 'work-day'}>
              <span className="work-day-column" style={cssVars({ to: totalOf(d) / top })}>
                {agents
                  .filter((id) => d.workingMs[id])
                  .map((id) => (
                    <span
                      key={id}
                      className="work-day-piece"
                      data-agent={agentKey(id)}
                      style={cssVars({ share: d.workingMs[id]! })}
                    />
                  ))}
              </span>
            </span>
          ))}
        </div>
        <div className="work-days-names">
          {days.map((d, i) => (
            <span key={d.day} className={i === at ? 'picked' : ''}>
              {nameOfColumn(days, i)}
            </span>
          ))}
        </div>
      </div>
      <Legend agents={agents} />
      <details className="fold">
        <summary>
          <span>Days as a table</span>
          <ChevronIcon size={14} className="chevron" />
        </summary>
        <div className="fold-body">
          <DayTable days={days} agents={agents} />
        </div>
      </details>
    </section>
  );
}

/** Every day of a week by name; of a month only every seventh day, counted from today. */
function nameOfColumn(days: Day[], i: number): string {
  if (days.length <= 7) return i === days.length - 1 ? 'Today' : formatDay(days[i]!.day, 'short');
  const ago = days.length - 1 - i;
  if (ago === 0) return 'Today';
  return ago % 7 === 0 ? formatDay(days[i]!.day, 'date') : '';
}

function Legend({ agents }: { agents: ProviderId[] }) {
  return (
    <ul className="work-legend" aria-hidden="true">
      {agents.map((id) => (
        <li key={id} data-agent={agentKey(id)}>
          <span className="work-swatch" />
          {agentName(id)}
        </li>
      ))}
    </ul>
  );
}

function DayTable({ days, agents }: { days: Day[]; agents: ProviderId[] }) {
  return (
    <table className="work-table">
      <thead>
        <tr>
          <th scope="col">Day</th>
          <th scope="col">All</th>
          {agents.map((id) => (
            <th key={id} scope="col">
              {agentName(id)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {days
          .filter((d) => totalOf(d) > 0)
          .reverse()
          .map((d) => (
            <tr key={d.day}>
              <th scope="row">{formatDay(d.day)}</th>
              <td>{keepUnits(formatSpan(totalOf(d)))}</td>
              {agents.map((id) => (
                <td key={id}>{d.workingMs[id] ? keepUnits(formatSpan(d.workingMs[id])) : '–'}</td>
              ))}
            </tr>
          ))}
      </tbody>
    </table>
  );
}
