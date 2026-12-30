import { useState } from 'react';
import { costWords, stateWords, whereWords, type LinkedView } from '../../shared/linked.js';
import type { LinkedId, ProviderHealth } from '../../shared/types.js';
import { AIS_COMMAND, linkedViews } from '../lib/linked.js';
import { AgentMark } from './AgentMark.js';
import { SwitchRow } from './Choices.js';
import { CommandLine } from './connections/CommandLine.js';
import { ChevronIcon } from './Icons.js';

interface LinkedAisProps {
  providers: ProviderHealth[];
  onSwitch: (id: LinkedId, isOn: boolean) => Promise<void>;
}

/** The AIs that were linked on the Mac, each with a switch. Without any there is one quiet line. */
export function LinkedAis({ providers, onSwitch }: LinkedAisProps) {
  const [saving, setSaving] = useState<LinkedId | null>(null);
  const ais = linkedViews(providers);

  if (ais.length === 0) {
    return (
      <details className="fold use-another-ai">
        <summary>
          Use another AI
          <ChevronIcon className="chevron" />
        </summary>
        <div className="fold-body">
          <p>
            Ollama, LM Studio, DeepSeek, Qwen, Hugging Face and others can take part. Link them on
            your Mac:
          </p>
          <CommandLine command={AIS_COMMAND} />
        </div>
      </details>
    );
  }

  return (
    <section className="settings-card" aria-label="AIs you linked">
      <h3 className="card-heading">AIs you linked</h3>
      {ais.map((ai) => (
        <SwitchRow
          key={ai.id}
          icon={<AgentMark agentId={ai.id} />}
          title={ai.name}
          hint={<Facts ai={ai} />}
          checked={ai.isOn && ai.isTested}
          disabled={saving !== null || !canSwitch(ai)}
          onChange={(isOn) => {
            setSaving(ai.id);
            void onSwitch(ai.id, isOn).finally(() => setSaving(null));
          }}
        />
      ))}
      <span className="option-card-desc linked-ais-foot">
        Their addresses, keys and models can only be changed on your Mac, with <code>{AIS_COMMAND}</code>.
      </span>
    </section>
  );
}

/** One that never passed its test, or was linked on another Mac, can only be put right on the Mac. */
const canSwitch = ({ isTested, state }: LinkedView): boolean => isTested && state !== 'not_here';

function Facts({ ai }: { ai: LinkedView }) {
  return (
    <>
      <span className="linked-ai-line">{whereWords(ai)}</span>
      <span className="linked-ai-line">
        {ai.isTested ? stateWords(ai) : 'Not tested yet. Test it on your Mac.'}
      </span>
      <span className="linked-ai-line">{costWords(ai)}</span>
    </>
  );
}
