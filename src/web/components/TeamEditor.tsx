import { useEffect, useState } from 'react';
import type { AccessOverview } from '../../shared/access.js';
import { MAX_TEAM_NAME_CHARS, teamProblem, type TeamSettings } from '../../shared/saved-teams.js';
import {
  COUNCIL_LENSES,
  MAX_AGENTS_PER_RUN,
  MAX_JOB_CHARS,
  isBuiltIn,
  type BuiltInId,
  type CouncilConfig,
  type CouncilLens,
  type ProviderHealth,
  type ProviderId,
} from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import {
  LENS_LABELS,
  MODE_LABELS,
  defaultRelaySteps,
  listAvailableAgents,
  type ComposerIntent,
} from '../lib/format.js';
import { pickerWords } from '../lib/linked.js';
import { describeAbsent, intentOf, teamFromSetup, type TeamSetup } from '../lib/saved-teams.js';
import type { EditedTeam } from '../lib/use-teams-sheet.js';
import { AgentMark } from './AgentMark.js';
import { SegmentedChoice, SwitchRow } from './Choices.js';
import { CopyIcon, GlobeIcon, TrashIcon } from './Icons.js';
import { RelaySteps } from './RelaySteps.js';

const WAYS: ReadonlyArray<{ value: ComposerIntent; label: string; desc: string }> = [
  { value: 'team', ...MODE_LABELS.collaborate },
  { value: 'council', ...MODE_LABELS.council },
  { value: 'relay', ...MODE_LABELS.relay },
  { value: 'parallel', ...MODE_LABELS.parallel },
  { value: 'single', label: 'One agent', desc: 'Always the same agent, with the same job' },
];

const JOB_HINTS: Record<BuiltInId, string> = {
  codex: 'For example: writes the text',
  claude: 'For example: checks numbers and sources',
  grok: 'For example: finds the latest news',
  antigravity: 'For example: looks for a simpler way',
};

const COUNCIL: CouncilConfig = { maxRounds: 2, anonymizePeers: true, lens: 'balanced', moderator: 'auto' };

function toSetup(team: TeamSettings, available: ProviderId[]): TeamSetup {
  return {
    intent: intentOf(team.mode, team.agents),
    agents: team.agents,
    quality: team.quality,
    councilConfig: { ...COUNCIL, lens: team.lens, moderator: team.moderator },
    relayConfig: team.steps.length > 0 ? team.steps : defaultRelaySteps(available),
    webAccess: team.webAccess,
    workspaceId: team.workspaceId,
  };
}

interface TeamEditorProps {
  team: TeamSettings;
  isNew: boolean;
  providers: ProviderHealth[];
  access: AccessOverview | null;
  /** Resolves to what went wrong, or null when it was saved. */
  onSave: (team: TeamSettings) => Promise<string | null>;
  /** Keeps what was typed so far, once something was changed. */
  progress: EditedTeam['progress'];
  onCancel: () => void;
  onCopy: (team: TeamSettings) => void;
  onDelete: () => void;
}

export function TeamEditor({
  team,
  isNew,
  providers,
  access,
  onSave,
  progress,
  onCancel,
  onCopy,
  onDelete,
}: TeamEditorProps) {
  const available = listAvailableAgents(providers);
  const start = progress.typed ?? team;
  const [name, setName] = useState(start.name);
  const [jobs, setJobs] = useState(start.jobs);
  const [setup, setSetup] = useState(() => toSetup(start, available));
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const change = (patch: Partial<TeamSetup>) => {
    markChanged();
    setProblem(null);
    setSetup((prev) => ({ ...prev, ...patch }));
  };
  const setJob = (id: ProviderId, job: string) => {
    markChanged();
    setJobs((prev) => ({ ...prev, [id]: job }));
  };

  const { intent, agents, councilConfig } = setup;
  const only = agents[0] ?? available[0] ?? 'claude';
  const shown = [...available, ...agents.filter((id) => !available.includes(id))];
  const isFull = agents.length >= MAX_AGENTS_PER_RUN;
  const current = teamFromSetup(
    intent === 'single' ? { ...setup, agents: [only] } : setup,
    name.trim(),
    jobs,
  );
  const markChanged = () => {
    progress.typed ??= current;
  };
  useEffect(() => {
    if (progress.typed) progress.typed = current;
  });
  const absent = describeAbsent(current.agents, providers);
  const projects = access?.projects ?? [];
  const folderGone = setup.workspaceId !== null && !projects.some((p) => p.id === setup.workspaceId);

  const save = async () => {
    const wrong = teamProblem(current);
    if (wrong) {
      setProblem(wrong);
      return;
    }
    setSaving(true);
    setProblem(await onSave(current));
    setSaving(false);
  };

  const jobInput = (id: ProviderId) => (
    <textarea
      rows={2}
      className="job-input"
      value={jobs[id] ?? ''}
      maxLength={MAX_JOB_CHARS}
      placeholder={isBuiltIn(id) ? JOB_HINTS[id] : 'Write the first draft'}
      aria-label={`Job of ${agentName(id)}`}
      onChange={(e) => setJob(id, e.target.value)}
    />
  );

  return (
    <>
      {/* What is typed after Save would not be saved, so nothing can be typed until it is done. */}
      <div className="sheet-body" inert={saving}>
        <div className="field-group">
          <label htmlFor="team-name" className="field-label">
            Name
          </label>
          <input
            id="team-name"
            type="text"
            className="field-input"
            maxLength={MAX_TEAM_NAME_CHARS}
            placeholder="For example: Newsletter"
            value={name}
            onChange={(e) => {
              markChanged();
              setProblem(null);
              setName(e.target.value);
            }}
          />
        </div>

        <div className="field-group">
          <label htmlFor="team-way" className="field-label">
            How they work
          </label>
          <select
            id="team-way"
            className="field-input"
            value={intent}
            onChange={(e) => change({ intent: e.target.value as ComposerIntent })}
          >
            {WAYS.map((way) => (
              <option key={way.value} value={way.value}>
                {way.label}
              </option>
            ))}
          </select>
          <span className="option-card-desc">{WAYS.find((way) => way.value === intent)?.desc}</span>
        </div>

        {intent === 'relay' ? (
          <RelaySteps
            steps={setup.relayConfig}
            available={available}
            onChange={(relayConfig) => change({ relayConfig })}
          />
        ) : intent === 'single' ? (
          <div className="field-group">
            <span className="field-label">Who answers</span>
            <span className="agent-select">
              <AgentMark agentId={only} />
              <select
                aria-label="Who answers"
                value={only}
                onChange={(e) => change({ agents: [e.target.value as ProviderId] })}
              >
                {shown.map((id) => (
                  <option key={id} value={id}>
                    {agentName(id)}
                  </option>
                ))}
              </select>
            </span>
            {jobInput(only)}
          </div>
        ) : (
          <div className="field-group">
            <span className="field-label">Who takes part, and with which job</span>
            {shown.map((id) => {
              const on = agents.includes(id);
              const linked = pickerWords(id, providers);
              return (
                <div key={id} className="team-member">
                  <SwitchRow
                    title={agentName(id)}
                    hint={linked?.long}
                    icon={<AgentMark agentId={id} />}
                    checked={on}
                    disabled={!on && (isFull || linked?.isOut)}
                    onChange={(join) =>
                      change({ agents: join ? [...agents, id] : agents.filter((a) => a !== id) })
                    }
                  />
                  {on && jobInput(id)}
                </div>
              );
            })}
            {isFull && shown.length > agents.length && (
              <span className="option-card-desc" role="status">
                {MAX_AGENTS_PER_RUN} can take part at most.
              </span>
            )}
            <span className="option-card-desc">
              You can leave a job empty. Then the agents decide for themselves.
            </span>
          </div>
        )}

        {absent && (
          <div className="attachment-warning" role="status">
            Right now: {absent}
          </div>
        )}

        {intent === 'council' && (
          <>
            <div className="field-group">
              <label htmlFor="team-lens" className="field-label">
                How they judge
              </label>
              <select
                id="team-lens"
                className="field-input"
                value={councilConfig.lens}
                onChange={(e) =>
                  change({ councilConfig: { ...councilConfig, lens: e.target.value as CouncilLens } })
                }
              >
                {COUNCIL_LENSES.map((lens) => (
                  <option key={lens} value={lens}>
                    {LENS_LABELS[lens].label}
                  </option>
                ))}
              </select>
              <span className="option-card-desc">{LENS_LABELS[councilConfig.lens].desc}</span>
            </div>
            <div className="field-group">
              <label htmlFor="team-moderator" className="field-label">
                Who writes the final answer
              </label>
              <select
                id="team-moderator"
                className="field-input"
                value={current.moderator}
                onChange={(e) =>
                  change({
                    councilConfig: {
                      ...councilConfig,
                      moderator: e.target.value as CouncilConfig['moderator'],
                    },
                  })
                }
              >
                <option value="auto">Picked for you</option>
                {agents.map((id) => (
                  <option key={id} value={id}>
                    {agentName(id)}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        <div className="field-group">
          <span className="field-label">Quality</span>
          <SegmentedChoice
            label="Quality"
            options={[
              { value: 'fast', label: 'Fast' },
              { value: 'deep', label: 'Deep' },
            ]}
            value={setup.quality}
            onChange={(quality) => change({ quality })}
          />
        </div>

        <SwitchRow
          title="Web search"
          hint="What each agent may use at most is set under Your AIs."
          icon={<GlobeIcon size={20} />}
          checked={setup.webAccess}
          onChange={(webAccess) => change({ webAccess })}
        />

        {(projects.length > 0 || folderGone) && (
          <div className="field-group">
            <label htmlFor="team-folder" className="field-label">
              Project folder
            </label>
            <select
              id="team-folder"
              className="field-input"
              value={setup.workspaceId ?? ''}
              onChange={(e) => change({ workspaceId: e.target.value || null })}
            >
              <option value="">None</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
              {folderGone && access && <option value={setup.workspaceId!}>Not there any more</option>}
            </select>
            <span className="option-card-desc">Agents can read and search the files in it.</span>
          </div>
        )}

        {!isNew && (
          <div className="turn-followups">
            <button type="button" className="btn-secondary" onClick={() => onCopy(current)}>
              <CopyIcon />
              Copy this team
            </button>
            <button type="button" className="btn-ghost danger" onClick={onDelete}>
              <TrashIcon />
              Delete
            </button>
          </div>
        )}
      </div>

      <div className="sheet-footer">
        {problem && (
          <p className="attachment-warning team-problem" role="alert">
            {problem}
          </p>
        )}
        <button type="button" className="btn-secondary" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn-primary" disabled={saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </>
  );
}
