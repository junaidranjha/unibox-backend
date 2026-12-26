import { contactsOf, locationOf, reactionEmoji, tappedText } from './message-content';

describe('places', () => {
  const place = (location: unknown) => locationOf({ type: 'location', location });

  it('are read from Meta and from a gateway event', () => {
    const cafe = { latitude: 51.5, longitude: -0.12, name: 'Cafe', address: '1 High Street' };
    expect(place({ ...cafe, url: 'https://example.test' })).toEqual(cafe);
    expect(locationOf({ event: 'message.received', data: { location: { latitude: 0, longitude: 0 } } })).toEqual({
      latitude: 0, longitude: 0, name: null, address: null,
    });
  });

  it.each([
    [null], ['51,0'], [{}], [{ latitude: '51.5', longitude: '0' }], [{ latitude: 91, longitude: 0 }],
    [{ latitude: 0, longitude: -181 }], [{ latitude: NaN, longitude: 0 }], [[1, 2]],
  ])('without a real position are left out: %j', (location) => expect(place(location)).toBeNull());

  it('cannot bring long or misleading text', () => {
    const found = place({ latitude: 1, longitude: 1, name: `a\u202eb\nc${'x'.repeat(9999)}`, address: { evil: true } });
    expect(found?.name).toHaveLength(200);
    expect(found?.name?.startsWith('ab cx')).toBe(true);
    expect(found?.address).toBeNull();
  });
});

describe('contact cards', () => {
  it('are read from Meta', () => {
    const contacts = [
      { name: { formatted_name: 'Ann Example', first_name: 'Ann' }, phones: [{ phone: '+1 555-000-2001', wa_id: '15550002001', type: 'CELL' }, { phone: '+1 555-000-2001' }] },
      { name: { first_name: 'Bo', last_name: 'Example' }, phones: [{ wa_id: '15550002002' }] },
      { name: 7, phones: 'none' },
      null,
      { phones: [{ phone: 'javascript:alert(1)' }, { phone: '<b>1234</b>' }, { phone: { a: 1 } }] },
    ];
    expect(contactsOf({ type: 'contacts', contacts })).toEqual([
      { name: 'Ann Example', phones: ['+1 555-000-2001'], origin: null },
      { name: 'Bo Example', phones: ['15550002002'], origin: null },
    ]);
  });

  it('of a customer who shares their own number have no name, and say how it was shared', () => {
    const phones = [{ phone: '+15550002001', wa_id: '15550002001', type: 'CELL' }];
    const contacts = [
      { origin: 'contact_request', phones },
      { origin: 'other', vcard: 'BEGIN:VCARD\nFN:Ann Example\nTEL:+15550002001\nEND:VCARD', phones },
      { origin: { a: 1 }, vcard: 7, phones },
    ];
    expect(contactsOf({ type: 'contacts', contacts })).toEqual([
      { name: null, phones: ['+15550002001'], origin: 'contact_request' },
      { name: 'Ann Example', phones: ['+15550002001'], origin: 'other' },
      { name: null, phones: ['+15550002001'], origin: null },
    ]);
  });

  it('whose name is their own number have no name, so it is not shown twice', () => {
    const card = (formatted_name: string, ...phones: string[]) => ({ name: { formatted_name }, phones: phones.map((phone) => ({ phone })) });
    const contacts = [
      card('+1 (555) 000-2001', '+15550002001'),
      card('+1 555 000 2002', '+1 555 000 2001', '+15550002002'),
      card('+1 555 000 2003', '+15550002001'), // another number says something
      card('Shop 15550002001', '+15550002001'),
      card('+1 555 000 2001'),
    ];
    expect(contactsOf({ type: 'contacts', contacts })).toEqual([
      { name: null, phones: ['+15550002001'], origin: null },
      { name: null, phones: ['+1 555 000 2001', '+15550002002'], origin: null },
      { name: '+1 555 000 2003', phones: ['+15550002001'], origin: null },
      { name: 'Shop 15550002001', phones: ['+15550002001'], origin: null },
      { name: '+1 555 000 2001', phones: [], origin: null },
    ]);
    expect(contactsOf({}, 'BEGIN:VCARD\nFN:+1 555-000-2001\nTEL:+15550002001\nEND:VCARD')).toEqual([
      { name: null, phones: ['+15550002001'], origin: null },
    ]);
  });

  it('are read from a contact file, also several in one', () => {
    const file = [
      'BEGIN:VCARD', 'VERSION:3.0', 'N:Example;Ann;;;', 'FN:Ann\\, Example', 'item1.TEL;waid=15550002001:+1 555 000 2001', 'END:VCARD',
      'BEGIN:VCARD', 'FN:Bo Exam', ' ple', 'TEL;VALUE=uri:tel:+15550002002', 'NOTE:TEL:123456', 'END:VCARD',
    ].join('\r\n');
    expect(contactsOf({ data: { type: 'contact' } }, file)).toEqual([
      { name: 'Ann, Example', phones: ['+1 555 000 2001'], origin: null },
      { name: 'Bo Example', phones: ['+15550002002'], origin: null },
    ]);
    expect(contactsOf({ type: 'sticker' }, 'hello')).toEqual([]);
  });

  it('are limited in number', () => {
    const many = Array.from({ length: 1000 }, () => ({ name: { formatted_name: 'A' }, phones: Array(100).fill({ phone: '12345' }) }));
    expect(contactsOf({ type: 'contacts', contacts: many })).toHaveLength(257);
  });
});

it('reads the text of a tapped button or list entry', () => {
  expect(tappedText({ type: 'button', button: { payload: 'p', text: 'Yes' } })).toBe('Yes');
  expect(tappedText({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: '1', title: 'Later' } } })).toBe('Later');
  expect(tappedText({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: '1', title: 'Monday' } } })).toBe('Monday');
  const entry = { id: '1', title: 'Saturday 10:00', description: 'Two hours' };
  expect(tappedText({ type: 'interactive', interactive: { type: 'list_reply', list_reply: entry } })).toBe('Saturday 10:00\nTwo hours');
  expect(tappedText({ type: 'button', button: { text: ['x'] } })).toBeNull();
  expect(tappedText({ type: 'text', text: { body: 'x' } })).toBeNull();
});

describe('reactions', () => {
  it.each(['👍', '❤️', '👍🏽', '👨‍👩‍👧‍👦', '🇬🇧', '1️⃣', '©️'])('accept %s', (emoji) => expect(reactionEmoji(emoji)).toBe(emoji));
  it.each([undefined, null, ''])('are taken back with %p', (value) => expect(reactionEmoji(value)).toBeNull());
  it.each(['hello', '123', '👍 click here', '<b>', 7, {}, '👍'.repeat(60)])('refuse %p', (value) =>
    expect(reactionEmoji(value)).toBeUndefined());
});
