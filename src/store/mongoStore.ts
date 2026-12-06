import type { SessionRecord, SessionStore } from '../types';

/**
 * MongoDB persistence: one document per session (turns, metrics and errors embedded),
 * keyed by session_id. The driver is imported lazily so file-store users never load it.
 */
export class MongoStore implements SessionStore {
  private colPromise: Promise<any> | null = null;

  constructor(
    private readonly uri: string,
    private readonly dbName: string,
  ) {}

  private collection(): Promise<any> {
    if (!this.colPromise) {
      this.colPromise = (async () => {
        const { MongoClient } = await import('mongodb');
        const client = new MongoClient(this.uri, { serverSelectionTimeoutMS: 5000 });
        await client.connect();
        const col = client.db(this.dbName).collection('voice_sessions');
        await col.createIndex({ started_at: -1 });
        return col;
      })();
      this.colPromise.catch(() => {
        this.colPromise = null; // allow a retry after a failed connect
      });
    }
    return this.colPromise;
  }

  async save(rec: SessionRecord): Promise<void> {
    const col = await this.collection();
    await col.replaceOne({ _id: rec.session_id }, { _id: rec.session_id, ...rec }, { upsert: true });
  }

  async get(id: string): Promise<SessionRecord | null> {
    const col = await this.collection();
    const doc = await col.findOne({ _id: id });
    if (!doc) return null;
    const { _id, ...rest } = doc;
    return rest as SessionRecord;
  }
}
