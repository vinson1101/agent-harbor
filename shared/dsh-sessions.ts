/** Metadata returned by the desktop DSH relay; selecting a target never dispatches a prompt. */
export interface DshSessions {
  defaultSessionId: string | null;
  selectedSessionId: string | null;
  effectiveSessionId: string | null;
  pending: boolean;
  sessions: Array<{ sessionId: string; title: string; cwd: string; deliverable: boolean; running: boolean; reason?: string }>;
}
