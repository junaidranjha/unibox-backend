/**
 * What we send by ourselves carries one of these as its `clientId`, so it goes out once. No browser may choose such an id.
 * When two chats are joined that both have the same one, one of them gets something added at the end.
 */
export const WELCOME = 'auto:welcome';
/** Followed by the time the number closed. */
export const AWAY = 'auto:away:';

export type Automatic = 'WELCOME' | 'AWAY' | 'PHONE';

/** Who sent a message that nobody typed. A phone's is a guess, going by the time. */
export function automaticKind({ isAutomatic, clientId }: { isAutomatic: boolean; clientId: string | null }): Automatic | null {
  if (!isAutomatic) return null;
  return clientId?.startsWith(WELCOME) ? 'WELCOME' : clientId?.startsWith(AWAY) ? 'AWAY' : 'PHONE';
}
