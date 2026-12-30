import fs from 'node:fs';

// Copies the members list. Was meant to run every night.
export function backup() {
  fs.copyFileSync('lists/members.json', `backup/members-${new Date().getDay()}.json`);
}
