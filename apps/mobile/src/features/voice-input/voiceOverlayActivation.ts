export interface VoiceOverlayStore<TSession> {
  readonly getSession: () => TSession | null;
  readonly activate: (session: TSession) => void;
  readonly deactivate: (session: TSession) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Keeps the root dictation overlay passive on cold start until dictation UI initializes a
 * voice session, avoiding eager native speech availability probes at boot.
 */
export function createVoiceOverlayStore<TSession>(): VoiceOverlayStore<TSession> {
  let activeSession: TSession | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    getSession: () => activeSession,
    activate: (session) => {
      if (activeSession === session) return;
      activeSession = session;
      notify();
    },
    deactivate: (session) => {
      if (activeSession !== session) return;
      activeSession = null;
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
