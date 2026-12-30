export type Version = readonly [major: number, minor: number, patch: number];

/** Whether a program's answer to `--version` names this version or a later one. Null when it names none. */
export function isSince(versionLine: string | undefined, since: Version): boolean | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionLine ?? '');
  if (!match) return null;
  for (const [i, wanted] of since.entries()) {
    const part = Number(match[i + 1]);
    if (part !== wanted) return part > wanted;
  }
  return true;
}
