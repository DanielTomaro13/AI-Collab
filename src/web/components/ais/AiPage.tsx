import { isBuiltIn, type ProviderId } from '../../../shared/types.js';
import { atWorkOn } from '../../lib/ais.js';
import { isSetUp } from '../../lib/format.js';
import { sayMoney } from '../../lib/linked.js';
import { useJobs } from '../../lib/use-jobs.js';
import type { useWorkload } from '../../lib/use-workload.js';
import { MemoryOfAi } from '../memory/MemoryOfAi.js';
import { AiBeside } from './AiBeside.js';
import { AiJobs } from './AiJobs.js';
import { AiLimits } from './AiLimits.js';
import { AiModels } from './AiModels.js';
import { AiState } from './AiState.js';
import { AiUse } from './AiUse.js';
import type { AisSheetProps } from './AisSheet.js';

export const MAC_IS_AWAY = 'Your Mac cannot be reached. This is shown again when it is back.';

interface AiPageProps extends Omit<AisSheetProps, 'sheet' | 'profiles' | 'onOpenNotes'> {
  agent: ProviderId;
  week: ReturnType<typeof useWorkload>;
  onShowMemory: () => void;
}

/** Everything about one AI. What the Mac does not say now is not shown as if it were true. */
export function AiPage({ agent, week, onShowMemory, ...app }: AiPageProps) {
  const { providers, usage, threadId, online, onOpenThread } = app;
  const health = providers.find(({ provider }) => provider === agent);
  const linked = health?.linked;
  const isThere = health !== undefined && (linked !== undefined || isSetUp(health));
  const work = atWorkOn(week, agent);
  const sum = week.data?.agents.find(({ agentId }) => agentId === agent);
  const lately = useJobs(agent, week.data ? `${work?.messageId}|${sum?.steps}` : null, online);
  const money = sayMoney(agent, providers, usage);
  // With a key it stays the same one when the Mac goes and comes back, with what is being written in it.
  const memory = (
    <MemoryOfAi key="memory" agent={agent} threadId={threadId} providers={providers} onShowAll={onShowMemory} onOpenThread={onOpenThread} />
  );

  if (!online) {
    return (
      <>
        <p className="notice-box" role="status">
          {MAC_IS_AWAY}
        </p>
        {memory}
        {(isBuiltIn(agent) || linked) && <AiBeside agent={agent} health={health} />}
      </>
    );
  }
  return (
    <>
      <AiState {...app} agent={agent} work={work} />
      {(isThere || money) && (
        <AiLimits
          agent={agent}
          providers={providers}
          usage={usage}
          shares={isThere ? week.data?.shares : undefined}
          onRefreshUsage={app.onRefreshUsage}
          onShare={(share) => void week.setShare(agent, share)}
        />
      )}
      <AiJobs lately={lately} work={sum} isKnown={week.data !== undefined} onOpenThread={onOpenThread} onOpenWork={app.onOpenWork} />
      {isThere && <AiUse {...app} agent={agent} health={health} linked={linked} />}
      {memory}
      {isThere && <AiModels health={health} lastModel={lately.jobs?.find(({ modelId, status }) => modelId && status === 'completed')?.modelId ?? null} />}
      {isThere && <AiBeside agent={agent} health={health} />}
    </>
  );
}
