import { MessageType } from '@prisma/client';
import { expectsReply, messageLabel, previewOf, readableText } from './message-label';

const { SYSTEM, TEXT, IMAGE, AUDIO } = MessageType;

describe('message labels', () => {
  it.each([
    [{ type: 'call', call: { video: false, missed: true } }, 'Missed voice call'],
    [{ type: 'call', call: { video: true, missed: true } }, 'Missed video call'],
    [{ type: 'call', call: { video: false, missed: false } }, 'Voice call'],
    [{ type: 'call' }, 'Voice call'],
    [{ type: 'sticker' }, 'Sticker'],
    [{ type: 'contact' }, 'Contact card'],
    [{ type: 'revoked' }, 'This message was deleted'],
    [{ type: 'masked' }, 'Open WhatsApp on your phone to see this message'],
    [{ type: 'button', button: { text: 'Yes please', payload: 'YES' } }, 'Yes please'],
    [{ type: 'interactive', interactive: { type: 'nfm_reply' } }, 'Answered a form'],
    [{ type: 'reaction', reaction: { message_id: 'x', emoji: '👍' } }, 'Reacted 👍'],
    [{ type: 'reaction', reaction: { message_id: 'x' } }, 'Took back a reaction'],
    [{ type: 'something-new' }, 'Unsupported message'],
    [null, 'Unsupported message'],
  ])('labels %j', (metadata, label) => {
    expect(messageLabel(SYSTEM, metadata)).toBe(label);
  });

  it('reads live gateway events, where the message is nested', () => {
    const event = { event: 'message.received', data: { type: 'call', call: { missed: true } } };
    expect(messageLabel(SYSTEM, event)).toBe('Missed voice call');
  });

  it('names media and leaves text messages alone', () => {
    expect(previewOf(IMAGE, 'a caption')).toBe('Photo: a caption');
    expect(previewOf(AUDIO, null, { type: 'voice' })).toBe('Voice message');
    expect(previewOf(TEXT, 'x'.repeat(200))).toBe('x'.repeat(160));
    expect(messageLabel(TEXT, null)).toBeNull();
  });

  it('hides contact files and encoded thumbnails, but keeps readable text', () => {
    expect(readableText(SYSTEM, 'BEGIN:VCARD\nVERSION:3.0')).toBeNull();
    expect(readableText(SYSTEM, '/9j/' + 'Ab1+'.repeat(60))).toBeNull();
    expect(readableText(SYSTEM, 'Your order is ready')).toBe('Your order is ready');
    const long = 'This is a long readable notice without any punctuation '.repeat(4);
    expect(readableText(SYSTEM, long)).toBe(long);
    expect(readableText(TEXT, 'A'.repeat(300))).toBe('A'.repeat(300));
  });

  it('knows that a tapped button waits for an answer and an old reaction does not', () => {
    expect(expectsReply(SYSTEM, { type: 'button', button: { text: 'Yes' } })).toBe(true);
    expect(expectsReply(SYSTEM, { type: 'media_placeholder' })).toBe(true);
    expect(expectsReply(SYSTEM, { type: 'reaction', reaction: { emoji: '👍' } })).toBe(false);
  });
});
