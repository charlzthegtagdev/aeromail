// Resets all local AeroMail state (D1, R2, KV, Durable Objects) and re-applies migrations.
// The demo dataset is seeded automatically on the next API request while DEMO_MODE=true.
//
// Usage: npm run db:reset:local   (stop `npm run dev` first)

import { rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stateDir = resolve(root, '.wrangler', 'state');

if (existsSync(stateDir)) {
  rmSync(stateDir, { recursive: true, force: true });
  console.log('Removed local Cloudflare state:', stateDir);
} else {
  console.log('No local Cloudflare state found (already clean).');
}

console.log('Applying D1 migrations locally...');
const result = spawnSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (result.status !== 0) {
  console.error('Migration failed. Run `npm run db:migrate:local` manually to see the error.');
  process.exit(result.status ?? 1);
}

console.log('');
console.log('Local state reset. Start the app with `npm run dev` and sign in with a demo account.');
