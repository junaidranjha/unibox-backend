import { BadRequestException } from '@nestjs/common';
import type { Env } from 'src/config/env.schema';
import { MetaRefusedError } from 'src/whatsapp/providers/meta-cloud.provider';
import { EmbeddedSignupService } from './embedded-signup.service';

const config: Partial<Env> = {
  EMBEDDED_SIGNUP_ENABLED: true,
  META_APP_ID: 'app',
  META_APP_SECRET: 'secret',
  META_GRAPH_API_URL: 'https://graph.test/v1',
};

describe('EmbeddedSignupService', () => {
  const setup = () => {
    const steps: string[] = [];
    const step = <T>(name: string, value: T) => jest.fn().mockImplementation(async () => (steps.push(name), value));
    const numbers = { assertNotConnected: step('is it new', undefined), create: step('save', { id: 'n1' }) };
    const whatsapp = {
      exchangeMetaCode: step('token', 'their-token'),
      findMetaPhone: step('check', { id: '5', displayPhone: '+1 5', verifiedName: 'Shop' }),
      worksNextToPhoneApp: step('is it on a phone', false),
      subscribeToMeta: step('subscribe', undefined),
    };
    const service = new EmbeddedSignupService(
      { get: (key: keyof Env) => config[key] } as never,
      numbers as never,
      whatsapp as never,
    );
    const connect = () => service.connect({ organizationId: 'org1', code: 'c', wabaId: '77', phoneNumberId: '5' });
    return { steps, numbers, whatsapp, connect };
  };

  it('receives messages only after the number is proven and free', async () => {
    const { steps, whatsapp, connect } = setup();
    await connect();
    expect(steps).toEqual(['token', 'check', 'is it on a phone', 'is it new', 'subscribe', 'save']);
    expect(whatsapp.findMetaPhone).toHaveBeenCalledWith('77', '5', 'their-token');
  });

  it("does not subscribe to an account whose number is not the caller's", async () => {
    const { steps, whatsapp, connect } = setup();
    whatsapp.findMetaPhone.mockRejectedValue(new Error('not in that account'));
    await expect(connect()).rejects.toThrow('not in that account');
    expect(steps).toEqual(['token']);
  });

  it('does not subscribe when another workspace has the number', async () => {
    const { steps, numbers, connect } = setup();
    numbers.assertNotConnected.mockRejectedValue(new Error('already connected'));
    await expect(connect()).rejects.toThrow('already connected');
    expect(steps).toEqual(['token', 'check', 'is it on a phone']);
  });

  it('refuses a number that is in the WhatsApp Business app, which has its own setting', async () => {
    const { steps, whatsapp, connect } = setup();
    whatsapp.worksNextToPhoneApp.mockResolvedValue(true);
    await expect(connect()).rejects.toThrow(/WhatsApp Business app/);
    expect(steps).toEqual(['token', 'check']);
  });

  it('answers with a sentence when Meta refuses to say', async () => {
    const { whatsapp, connect } = setup();
    whatsapp.worksNextToPhoneApp.mockRejectedValue(new MetaRefusedError('GET <id>', 400, { code: 100, error_subcode: 33 }));
    await expect(connect()).rejects.toThrow(BadRequestException);
  });
});
