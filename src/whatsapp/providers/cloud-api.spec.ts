import { fetchFile } from './cloud-api';

const answer = (parts: string[], headers: Record<string, string> = {}): void => {
  const body = new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(new TextEncoder().encode(p));
      c.close();
    },
  });
  jest.spyOn(global, 'fetch').mockResolvedValue(new Response(body, { headers }));
};

describe('fetchFile', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['the right size', { 'content-length': '6' }],
    ['no size', {}],
    ['too small a size', { 'content-length': '2' }],
    ['too large a size', { 'content-length': '9' }],
  ])('returns exactly the file when the server announces %s', async (_name, headers) => {
    answer(['abc', 'def'], { ...headers, 'content-type': 'image/png' });
    const file = await fetchFile('https://x', {}, 10);
    expect(file.data.toString()).toBe('abcdef');
    expect(file.mimeType).toBe('image/png');
  });

  it('refuses a large file before downloading it', async () => {
    answer(['a'], { 'content-length': '11' });
    await expect(fetchFile('https://x', {}, 10)).rejects.toThrow('too large');
  });

  it('stops when more arrives than announced', async () => {
    answer(['abcdef', 'ghijkl'], { 'content-length': '6' });
    await expect(fetchFile('https://x', {}, 10)).rejects.toThrow('too large');
  });
});
