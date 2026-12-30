import type { LibraryEntry } from '../../../shared/library.js';

/** The address without what every address begins with. */
const placeOf = (link: string) => link.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');

/** On the page of a skill that somebody else made: where it comes from, and what of it was left out. */
export function SkillSourceNote({ source }: { source: NonNullable<LibraryEntry['source']> }) {
  const { link, commit, leftOut } = source;
  return (
    <div className="library-notice">
      <p>
        From <bdi className="skill-source">{placeOf(link)}</bdi>
        {commit && `, version ${commit.slice(0, 7)}`}, not from us.
      </p>
      {leftOut.length > 0 && <p>Left out: {leftOut.join(', ')}. AI-Collab never runs these.</p>}
    </div>
  );
}
