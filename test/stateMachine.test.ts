import { describe, expect, it } from 'vitest';
import { IllegalTransitionError, mustTransition, transition, type SessionEvent } from '../src/session/stateMachine';
import type { SessionState } from '../src/types';

const EVENTS: SessionEvent[] = ['START', 'SPEECH_ENDED', 'EMPTY_UTTERANCE', 'REPLY_READY', 'REPLY_FINISHED', 'BARGE_IN', 'GOODBYE', 'END'];
const STATES: SessionState[] = ['IDLE', 'LISTENING', 'THINKING', 'SPEAKING', 'ENDED'];

describe('session state machine', () => {
  it('follows the happy path IDLE -> LISTENING -> THINKING -> SPEAKING -> LISTENING', () => {
    let s: SessionState = 'IDLE';
    s = mustTransition(s, 'START');
    expect(s).toBe('LISTENING');
    s = mustTransition(s, 'SPEECH_ENDED');
    expect(s).toBe('THINKING');
    s = mustTransition(s, 'REPLY_READY');
    expect(s).toBe('SPEAKING');
    s = mustTransition(s, 'REPLY_FINISHED');
    expect(s).toBe('LISTENING');
  });

  it('barge-in returns SPEAKING (and THINKING) to LISTENING', () => {
    expect(transition('SPEAKING', 'BARGE_IN')).toBe('LISTENING');
    expect(transition('THINKING', 'BARGE_IN')).toBe('LISTENING');
  });

  it('drops noise-only utterances without an LLM turn', () => {
    expect(transition('THINKING', 'EMPTY_UTTERANCE')).toBe('LISTENING');
  });

  it('lets a reply with no audio finish (e.g. TTS down)', () => {
    expect(transition('THINKING', 'REPLY_FINISHED')).toBe('LISTENING');
  });

  it('can reach ENDED from every non-terminal state', () => {
    for (const s of STATES.filter((x) => x !== 'ENDED')) expect(transition(s, 'END')).toBe('ENDED');
  });

  it('ENDED is terminal: every event is illegal', () => {
    for (const e of EVENTS) expect(transition('ENDED', e)).toBeNull();
  });

  it('rejects illegal transitions', () => {
    expect(transition('IDLE', 'SPEECH_ENDED')).toBeNull();
    expect(transition('LISTENING', 'REPLY_READY')).toBeNull();
    expect(transition('LISTENING', 'BARGE_IN')).toBeNull(); // nothing to interrupt
    expect(transition('SPEAKING', 'SPEECH_ENDED')).toBeNull();
    expect(() => mustTransition('IDLE', 'REPLY_READY')).toThrow(IllegalTransitionError);
  });

  it('only a goodbye line takes LISTENING to SPEAKING without a user turn', () => {
    expect(transition('LISTENING', 'GOODBYE')).toBe('SPEAKING');
    expect(transition('THINKING', 'GOODBYE')).toBeNull();
  });
});
