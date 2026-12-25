import { addSoon } from './add-soon';

const queue = (add: () => Promise<unknown>) => ({ add: jest.fn(add) }) as never;

it('adds the job, and does not wait for a Redis that is down', async () => {
  const up = { add: jest.fn().mockResolvedValue({}) };
  await addSoon(up as never, 'mail', { a: 1 });
  expect(up.add).toHaveBeenCalledWith('mail', { a: 1 });

  await expect(addSoon(queue(() => new Promise(() => undefined)), 'mail', {}, 20)).rejects.toThrow('does not answer');
  await expect(addSoon(queue(() => Promise.reject(new Error('full'))), 'mail', {})).rejects.toThrow('full');
});
