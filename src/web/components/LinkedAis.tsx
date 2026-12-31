import { useState } from 'react';
import { costWords, whereWords, type LinkedView } from '../../shared/linked.js';
import type { LinkedId } from '../../shared/types.js';
import { AgentMark } from './AgentMark.js';
import { SwitchRow } from './Choices.js';

interface LinkedSwitchProps {
  ai: LinkedView;
  onSwitch: (id: LinkedId, isOn: boolean) => Promise<void>;
}

/** One that never passed its test, or was linked on another Mac, can only be put right on the Mac. */
const canSwitch = ({ isTested, state }: LinkedView): boolean => isTested && state !== 'not_here';

/** Whether an AI that was linked on the Mac may be asked at all, and what is known about it. */
export function LinkedSwitch({ ai, onSwitch }: LinkedSwitchProps) {
  const [saving, setSaving] = useState(false);
  return (
    <SwitchRow
      icon={<AgentMark agentId={ai.id} size={28} />}
      title={`Ask ${ai.name}`}
      hint={
        <>
          <span className="linked-ai-line">{whereWords(ai)}</span>
          <span className="linked-ai-line">{costWords(ai)}</span>
        </>
      }
      checked={ai.isOn && ai.isTested}
      disabled={saving || !canSwitch(ai)}
      onChange={(isOn) => {
        setSaving(true);
        void onSwitch(ai.id, isOn).finally(() => setSaving(false));
      }}
    />
  );
}
