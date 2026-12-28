const SHELL_ASSET_RE = /\/assets\/index-[A-Za-z0-9_-]+\.js/;

export function readLoadedShellAsset(doc: Document = document): string | null {
  const script = doc.querySelector('script[type="module"][src*="/assets/"]');
  const src = script?.getAttribute('src') ?? '';
  const match = src.match(SHELL_ASSET_RE);
  return match?.[0] ?? null;
}

export function parseShellAssetFromHtml(html: string): string | null {
  const match = html.match(SHELL_ASSET_RE);
  return match?.[0] ?? null;
}

export async function fetchDeployedShellAsset(): Promise<string | null> {
  try {
    const res = await fetch('/', {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { Accept: 'text/html' },
    });
    if (!res.ok) return null;
    return parseShellAssetFromHtml(await res.text());
  } catch {
    return null;
  }
}

/** Whether a reload right now would lose something: an open sheet, a picture, text being typed. */
export function isBusy(sending: boolean, doc: Document = document): boolean {
  if (sending || doc.querySelector('dialog[open], [data-unsent]')) return true;
  const field = doc.activeElement;
  return (
    (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) &&
    field.value !== ''
  );
}

export function shellAssetsDiffer(loaded: string | null, deployed: string | null): boolean {
  return Boolean(loaded && deployed && loaded !== deployed);
}

export async function deployedShellIsNewer(doc: Document = document): Promise<boolean> {
  const loaded = readLoadedShellAsset(doc);
  if (!loaded) return false;
  const deployed = await fetchDeployedShellAsset();
  return shellAssetsDiffer(loaded, deployed);
}
