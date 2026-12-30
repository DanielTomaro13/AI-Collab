import fs from 'node:fs';

const FILE = new URL('../lists/tools.json', import.meta.url);
const DAYS = 7;

export const allTools = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const save = (tools) => fs.writeFileSync(FILE, JSON.stringify(tools, null, 2));

export function lend(id, name, mail) {
  const tools = allTools();
  const tool = tools.find((t) => t.id === id);
  if (!tool || tool.lentTo) return false;
  const due = new Date(Date.now() + DAYS * 86400000).toISOString().slice(0, 10);
  Object.assign(tool, { lentTo: name, mail, due });
  save(tools);
  return true;
}

export function giveBack(id) {
  const tools = allTools();
  const tool = tools.find((t) => t.id === id);
  if (tool) Object.assign(tool, { lentTo: null, mail: null, due: null });
  save(tools);
}
