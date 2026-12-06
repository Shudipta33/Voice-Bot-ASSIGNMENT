import type { AppConfig } from '../config';
import type { SessionRecord, SessionStore } from '../types';
import type { Logger } from '../util/log';
import { VoiceSession, type SessionDeps } from './session';

export class CapacityError extends Error {
  constructor() {
    super('Too many active sessions');
    this.name = 'CapacityError';
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, VoiceSession>();

  constructor(
    private readonly cfg: AppConfig,
    private readonly store: SessionStore,
    private readonly makeDeps: () => Omit<SessionDeps, 'id' | 'onEnded'>,
    private readonly log: Logger,
    private readonly opts: { connectTimeoutMs?: number; keepEndedMs?: number } = {},
  ) {}

  activeCount(): number {
    return [...this.sessions.values()].filter((s) => s.state !== 'ENDED').length;
  }

  /** POST /sessions */
  create(): VoiceSession {
    if (this.activeCount() >= this.cfg.maxSessions) throw new CapacityError();
    const session = new VoiceSession({
      ...this.makeDeps(),
      onEnded: (s) => {
        const t = setTimeout(() => this.sessions.delete(s.id), this.opts.keepEndedMs ?? 60_000);
        t.unref();
      },
    });
    this.sessions.set(session.id, session);

    // A session nobody connected to must not leak.
    const t = setTimeout(() => {
      if (session.state === 'IDLE') void session.abandon();
    }, this.opts.connectTimeoutMs ?? 30_000);
    t.unref();
    this.log.info(`session ${session.id} created`);
    return session;
  }

  get(id: string): VoiceSession | undefined {
    return this.sessions.get(id);
  }

  /** GET /sessions/:id — live sessions come from memory, finished ones from the store. */
  async getRecord(id: string): Promise<SessionRecord | null> {
    const live = this.sessions.get(id);
    if (live) return live.snapshot();
    return this.store.get(id);
  }
}
