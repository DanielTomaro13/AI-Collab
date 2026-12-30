// From version 25 on, Node has a localStorage of its own. It hides the one of the page in tests that stand in for a browser.
const page = (globalThis as { jsdom?: { window: Record<string, unknown> } }).jsdom?.window;
if (page) {
  for (const name of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
  }
}
