import { holderAfter } from './joined-chats';

describe('who has the chat after two are joined', () => {
  const works = (...ids: string[]) => (id: string) => ids.includes(id);
  const all = works('sam', 'alex');
  const has = (holder: string | null, isUntouched = false) => ({ holder, isUntouched });

  it.each([
    ['the same person', 'sam', 'sam', works(), 'sam'],
    ['nobody', null, null, works(), null],
    ['only the older one is given, to somebody who works on this number', 'sam', null, all, 'sam'],
    ['only the newer one is given, to somebody who works on this number', null, 'sam', all, 'sam'],
  ])('%s', (_, older, newer, worksOnNumber, holder) => {
    expect(holderAfter(has(older), has(newer), worksOnNumber)).toBe(holder);
  });

  it('waits when the holder could not see the chat that nobody has', () => {
    expect(holderAfter(has('sam'), has(null), works('alex'))).toBeUndefined();
    expect(holderAfter(has(null), has('sam'), works('alex'))).toBeUndefined();
  });

  it('waits for two people, unless the app gave the newer one out and nobody touched it', () => {
    expect(holderAfter(has('sam'), has('alex'), all)).toBeUndefined();
    expect(holderAfter(has('sam'), has('alex', true), all)).toBe('sam');
    expect(holderAfter(has('sam', true), has('alex'), all)).toBeUndefined();
    expect(holderAfter(has('sam'), has('alex', true), works('alex'))).toBeUndefined();
  });
});
