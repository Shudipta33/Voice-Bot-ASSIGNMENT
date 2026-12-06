import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SessionRecord, SessionStore } from '../types';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** One JSON file per session under <dataDir>/sessions. Zero setup; good for local runs and tests. */
export class FileStore implements SessionStore {
  private readonly dir: string;
  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'sessions');
  }

  private file(id: string): string {
    if (!SAFE_ID.test(id)) throw new Error('Invalid session id');
    return path.join(this.dir, `${id}.json`);
  }

  async save(rec: SessionRecord): Promise<void> {
    await fs.promises.mkdir(this.dir, { recursive: true });
    const target = this.file(rec.session_id);
    const tmp = `${target}.${randomUUID()}.tmp`; // unique, so concurrent saves never fight over one temp file
    await fs.promises.writeFile(tmp, JSON.stringify(rec, null, 2));
    await fs.promises.rename(tmp, target); // atomic replace: readers never see half a file
  }

  async get(id: string): Promise<SessionRecord | null> {
    if (!SAFE_ID.test(id)) return null;
    try {
      return JSON.parse(await fs.promises.readFile(this.file(id), 'utf8')) as SessionRecord;
    } catch (err: any) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }
}
