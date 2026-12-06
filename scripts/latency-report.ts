// Build a latency report from sessions that are already saved.
//
//   npm run report -- <session_id> [<session_id> ...]        # from the running server (GET /sessions/:id)
//   npm run report -- --files                                 # every JSON in data/sessions (file store)
//   npm run report -- <id> --url http://localhost:3000
//
// If you use MongoDB, the same numbers come from an aggregation; see README "Latency report".
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadConfig } from '../src/config';
import type { SessionRecord } from '../src/types';
import { buildReport } from './lib/report';

const args = process.argv.slice(2);
const cfg = loadConfig();
const urlIdx = args.indexOf('--url');
const url = (urlIdx >= 0 ? args[urlIdx + 1] : `http://localhost:${cfg.port}`).replace(/\/$/, '');
const ids = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--url');

const records: SessionRecord[] = [];
if (args.includes('--files')) {
  const dir = path.join(cfg.dataDir, 'sessions');
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (f.endsWith('.json')) records.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  }
} else if (ids.length) {
  for (const id of ids) {
    const r = await fetch(`${url}/sessions/${id}`);
    if (!r.ok) {
      console.error(`GET ${url}/sessions/${id} -> HTTP ${r.status}`);
      process.exit(1);
    }
    records.push((await r.json()) as SessionRecord);
  }
} else {
  console.error('Give one or more session ids, or --files. Example: npm run report -- <session_id>');
  process.exit(1);
}

const report = buildReport(records);
console.log(report);
const outDir = path.join(ROOT, 'reports');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `latency-${Date.now()}.md`);
fs.writeFileSync(out, report + '\n');
console.log(`\nSaved ${out}`);
