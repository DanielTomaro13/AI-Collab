import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { besideWords } from '../../lib/ais.js';
import { WithCode } from '../WithCode.js';

/** What it knows or keeps that this app has nothing to do with. */
export function AiBeside({ agent, health }: { agent: ProviderId; health: ProviderHealth | undefined }) {
  return (
    <section className="settings-card" aria-label="Beside this app">
      <h3 className="card-heading">Beside this app</h3>
      <span className="option-card-desc">
        <WithCode text={besideWords(agent, health)} />
      </span>
    </section>
  );
}
