import { isBuiltIn, type ProviderHealth } from '../../../shared/types.js';
import { modelSettings, modelWords } from '../../lib/ais.js';
import { AIS_COMMAND } from '../../lib/linked.js';
import { ChevronIcon } from '../Icons.js';

/** Which models it answers with. They are chosen on the Mac. */
export function AiModels({ health, lastModel }: { health: ProviderHealth; lastModel: string | null }) {
  const { provider: agent, transport } = health;
  const { fast, deep } = health.capabilities.models;
  const settings = isBuiltIn(agent) ? modelSettings(agent, transport) : null;
  return (
    <section className="settings-card" aria-label="Its models">
      <h3 className="card-heading">Its models</h3>
      <dl className="ai-models">
        <dt>Fast</dt>
        <dd>{modelWords(agent, fast)}</dd>
        <dt>Deep</dt>
        <dd>{modelWords(agent, deep)}</dd>
      </dl>
      {lastModel && <span className="option-card-desc ai-last-model">The last answer came from {lastModel}.</span>}
      {settings ? (
        <details className="fold">
          <summary>
            How to change them
            <ChevronIcon className="chevron" />
          </summary>
          <p className="fold-body">
            On your Mac, in the file <code>.env</code>: <code>{settings.fast}</code> and <code>{settings.deep}</code>. Then start the
            app again.
          </p>
        </details>
      ) : (
        <span className="option-card-desc">
          Changed on your Mac with <code>{AIS_COMMAND}</code>. So are its address and its key.
        </span>
      )}
    </section>
  );
}
