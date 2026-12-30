import { CONNECT_COMMAND } from '../../lib/connections.js';
import { CommandLine } from './CommandLine.js';

/** Where the library offers to take over a skill: it is done on the Mac. */
export function AddSkill() {
  return (
    <section className="add-skill" aria-label="A skill from somebody else">
      <h3 className="card-heading">A skill from somebody else</h3>
      <p className="option-card-desc">
        From a link or a folder. That is done on your Mac, where you can read all of it first. In Terminal, in the
        folder of AI-Collab, type:
      </p>
      <CommandLine command={CONNECT_COMMAND} />
    </section>
  );
}
