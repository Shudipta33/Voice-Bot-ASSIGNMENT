import type { AppConfig } from '../config';
import type { SessionStore } from '../types';
import { FileStore } from './fileStore';
import { MongoStore } from './mongoStore';

export function createStore(cfg: AppConfig): SessionStore {
  return cfg.mongoUri ? new MongoStore(cfg.mongoUri, cfg.mongoDb) : new FileStore(cfg.dataDir);
}
