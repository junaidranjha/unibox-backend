import { describeRefusal, refusedSend } from './send-error';

const refusal = (error: object): string => JSON.stringify({ error });

describe('refusedSend', () => {
  it('keeps the codes for the log and leaves out what the provider wrote', () => {
    const body = refusal({
      message: '(#131026) Message undeliverable to 15550002001: "Is my bike ready?"',
      code: 131026,
      error_subcode: 2494073,
      error_data: { details: 'Recipient 15550002001 is not available' },
    });
    const err = refusedSend('Meta', 400, body);
    expect(err.message).toBe('Meta send failed: status 400, code 131026/2494073');
    expect(err).toMatchObject({ code: 131026, canRetry: true });
    expect(err.reason).toContain('may not use WhatsApp');
  });

  it.each([
    ['plain text', 'cannot reach 15550002001', 500],
    ['a code that is text', refusal({ code: '15550002001' }), 400],
    ['null', 'null', 400],
  ])('says only the status for %s', (_name, body, status) => {
    expect(refusedSend('Unofficial', status, body).message).toBe(
      `Unofficial send failed: status ${status}, code -/-`,
    );
  });

  it('still takes a 401 without a code as an expired connection', () => {
    // Not Meta's own answer, so it gets the sentence but not the code.
    const unclear = refusedSend('Meta', 401, 'bad token');
    expect([unclear.reason, unclear.code]).toEqual([expect.stringContaining('expired'), undefined]);
  });

  it('describes other refused requests in the same way', () => {
    expect(describeRefusal(400, refusal({ code: 100, message: 'token abc' }))).toEqual({
      log: 'status 400, code 100/-',
      code: 100,
    });
  });

  it("adds Meta's trace id, but nothing else that stands in its place", () => {
    const log = (fbtrace_id: unknown) => describeRefusal(400, refusal({ code: 100, fbtrace_id })).log;
    expect(log('AbC1_d-EfGh')).toBe('status 400, code 100/-, trace AbC1_d-EfGh');
    for (const other of ['15550002001', 'to 15550002001', 'a'.repeat(65), '', 7, null]) {
      expect(log(other)).toBe('status 400, code 100/-');
    }
  });
});
