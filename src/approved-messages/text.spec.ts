import { blanksOf, preparedMessages, problemWith, sameWords, templateName, toTemplate } from './text';

describe('the text of an approved message', () => {
  it('becomes a template with one number and one example for every blank', () => {
    const text = 'Hello [First name], see you on [Date]. Bye [ First name ]!';
    expect(blanksOf(text)).toEqual(['First name', 'Date']);
    expect(toTemplate(text, { 'First name': 'Anna', Date: '3 May' })).toEqual({
      text: 'Hello {{1}}, see you on {{2}}. Bye {{3}}!',
      examples: ['Anna', '3 May', 'Anna'],
    });
  });

  it.each([
    ['', 'Write the message'],
    ['Hello {{1}}, how are you?', 'for itself'],
    ['Hello [], how are you?', 'needs a name'],
    ['Hello [First name, how are you?', 'needs a name'],
    ['Hello ]First name[, how are you?', 'needs a name'],
    [`Hello [${'x'.repeat(41)}], how are you?`, 'needs a name'],
    ['Hello [First\nname], how are you?', 'needs a name'],
    ['[First name], how are you?', 'starts with a blank'],
    ['Your visit is on [Date].', 'ends with a blank'],
    ['Hello [First name] [Last name], how are you?', 'side by side'],
    [`Hello ${'x'.repeat(1024)}`, '6 characters too many'],
  ])('says what is wrong with "%.40s"', (text, words) => {
    expect(problemWith(text)).toContain(words);
  });

  it('accepts what WhatsApp accepts, in any language', () => {
    expect(problemWith('Hello [First name], your visit is on [Date]. See you then.')).toBeNull();
    expect(problemWith('مرحبا [الاسم]، موعدك يوم [التاريخ]. نراك قريبا.')).toBeNull();
    expect(problemWith('x'.repeat(1024))).toBeNull();
  });

  it('knows the same words with other names for the blanks', () => {
    expect(sameWords('Hello [First name],  see you', 'hello [Name], see you ')).toBe(true);
    expect(sameWords('Hello [First name], see you', 'Hello [First name], see you soon')).toBe(false);
  });

  it('gives every template a new name that Meta accepts', () => {
    expect(templateName('Größe & Zeit?')).toMatch(/^gr_e_zeit_[0-9a-f]{8}$/);
    expect(templateName('تذكير')).toMatch(/^message_[0-9a-f]{8}$/);
    expect(templateName('Same')).not.toBe(templateName('Same'));
  });

  it('prepares messages that are fine to send, whatever the company is called', () => {
    for (const company of ['Acme', 'Bits [and] {{Bobs}}', '[]']) {
      for (const { text, examples } of preparedMessages(company)) {
        expect(problemWith(text)).toBeNull();
        expect(Object.keys(examples)).toEqual(blanksOf(text));
      }
    }
  });
});
