import type { SessionState } from '../types';

export type SessionEvent =
  | 'START' // client connected
  | 'SPEECH_ENDED' // VAD declared end of utterance
  | 'EMPTY_UTTERANCE' // noise / nothing recognised -> no LLM call
  | 'REPLY_READY' // first agent audio produced
  | 'REPLY_FINISHED' // reply finished playing (or there was nothing to play)
  | 'BARGE_IN' // user spoke over the agent (or while it was thinking)
  | 'GOODBYE' // timeout/max-duration goodbye line starts
  | 'END'; // any state -> ENDED

/**
 * Transition table = the single source of truth for the session lifecycle.
 * Deviations from the spec's Figure 2 (all deliberate):
 *  - THINKING + BARGE_IN -> LISTENING: users also talk while the agent is "thinking".
 *  - THINKING + EMPTY_UTTERANCE -> LISTENING: noise-only utterances are dropped.
 *  - THINKING + REPLY_FINISHED -> LISTENING: reply produced no audio (e.g. TTS down).
 *  - LISTENING + GOODBYE -> SPEAKING: goodbye line before call_ended.
 */
const TABLE: Record<SessionState, Partial<Record<SessionEvent, SessionState>>> = {
  IDLE: { START: 'LISTENING', END: 'ENDED' },
  LISTENING: { SPEECH_ENDED: 'THINKING', GOODBYE: 'SPEAKING', END: 'ENDED' },
  THINKING: {
    REPLY_READY: 'SPEAKING',
    EMPTY_UTTERANCE: 'LISTENING',
    REPLY_FINISHED: 'LISTENING',
    BARGE_IN: 'LISTENING',
    END: 'ENDED',
  },
  SPEAKING: { REPLY_FINISHED: 'LISTENING', BARGE_IN: 'LISTENING', END: 'ENDED' },
  ENDED: {},
};

/** Returns the next state, or null if the transition is illegal. */
export function transition(state: SessionState, event: SessionEvent): SessionState | null {
  return TABLE[state][event] ?? null;
}

export class IllegalTransitionError extends Error {
  constructor(
    public readonly state: SessionState,
    public readonly event: SessionEvent,
  ) {
    super(`Illegal transition: ${state} + ${event}`);
    this.name = 'IllegalTransitionError';
  }
}

export function mustTransition(state: SessionState, event: SessionEvent): SessionState {
  const next = transition(state, event);
  if (!next) throw new IllegalTransitionError(state, event);
  return next;
}
