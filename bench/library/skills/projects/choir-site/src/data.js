import fs from 'node:fs';

const FILE = 'lists/choir.json';

export const read = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
export const write = (all) => fs.writeFileSync(FILE, JSON.stringify(all));
