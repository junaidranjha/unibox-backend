import type { ConversationContactDto } from 'src/conversations/dto/conversation.dto';

/** The socket event `alert`, for one person. The browser makes a sound or a pop-up of it. */
export interface LiveAlertDto {
  kind: 'MESSAGE' | 'MENTION' | 'QUIET_OVER' | 'REMINDER';
  sound: boolean;
  popup: boolean;
  /** Only after quiet hours there can be several. */
  whatsappNumberIds: string[];
  /** Null after quiet hours. */
  conversationId: string | null;
  /** This and the words are null when the person does not want them on the screen. */
  contact: ConversationContactDto | null;
  /** Who wrote the note. */
  byName: string | null;
  /** Null for a reminder, too. */
  text: string | null;
  /** After quiet hours: how many wrote and still wait. */
  customers: number | null;
}
