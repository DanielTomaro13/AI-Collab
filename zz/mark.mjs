// Temporary: marks what happens to typed text. Never part of the app.
import fs from 'node:fs';
const P = (text) => `(globalThis.__log||=[]).push(performance.now().toFixed(1)+" "+${text});`;
function edit(file, pairs) {
  let s = fs.readFileSync(file, 'utf8');
  for (const [from, to] of pairs) {
    if (s.split(from).length !== 2) throw new Error(`${file}: ${s.split(from).length - 1} x ${from}`);
    s = s.replace(from, () => to);
  }
  fs.writeFileSync(file, s);
}
edit('node_modules/react-dom/cjs/react-dom-client.production.js', [
  ['  node = value;\n  return node !== lastValue ?', `  if ("TEXTAREA" === node.tagName) ${P('"react compares, box "+value.length+" known "+lastValue.length')}\n  node = value;\n  return node !== lastValue ?`],
  ['function updateTextarea(element, value, defaultValue) {\n', `function updateTextarea(element, value, defaultValue) {\n  if (""+value !== element.value) ${P('"react puts "+(""+value).length+" over "+element.value.length')}\n`],
  ['  defaultValue = getToStringValue(value);\n  element.defaultValue = defaultValue;\n', `  ${P('"react prepares the box"')}\n  defaultValue = getToStringValue(value);\n  element.defaultValue = defaultValue;\n`],
  ['  nativeEvent\n) {\n  if (_enabled) {\n', `  nativeEvent\n) {\n  if (/input|focusin|focusout|change/i.test(domEventName)) ${P('"event "+domEventName+" phase "+(eventSystemFlags&4?"capture":"bubble")+" listening "+_enabled+" box "+(nativeEvent.target&&nativeEvent.target.value!==undefined?nativeEvent.target.value.length:"-")')}\n  if (_enabled) {\n`],
]);
edit('src/web/lib/drafts.ts', [
  ['function write(key: string, value: string | null): void {\n', `function write(key: string, value: string | null): void {\n  // @ts-ignore\n  ${P('"app saves "+key+" "+(value===null?"nothing":value.length)')}\n`],
]);
edit('src/web/components/Composer.tsx', [
  ['onChange={(e) => (running ?', `onChange={(e) => ((((globalThis as any).__log ||= []).push(performance.now().toFixed(1) + ' app hears ' + e.target.value.length + ' running ' + running)), running ?`],
]);
edit('src/web/App.tsx', [
  ["    setDraft(onItsWay ? '' : saved);\n", `    ((globalThis as any).__log ||= []).push(performance.now().toFixed(1) + ' app reads the draft ' + saved.length);\n    setDraft(onItsWay ? '' : saved);\n`],
]);
