import type { Type } from '@nestjs/common';
import { SendApprovedMessageDto } from 'src/approved-messages/approved-message.dto';
import { validation } from 'src/http-setup';
import { NumberHoursDto } from 'src/number-hours/dto/number-hours.dto';
import { UpdateMemberPermissionsDto } from 'src/users/dto/user.dto';
import { ReconnectDto, UnofficialConnectDto, UpdateWhatsAppNumberDto } from 'src/whatsapp-numbers/dto/whatsapp-number.dto';

/** What the server makes of a request, with the settings of main.ts. */
const check = (metatype: Type, body: object): Promise<any> => validation().transform(body, { type: 'body', metatype });
const APPROVED = { name: 'A', text: 'A', language: 'en', examples: {} };
const CONNECT = { displayName: 'Phone', displayPhone: '+15550001000' };
const hours = (isOn: unknown, welcome: unknown, away: unknown): object => ({
  isOn, timeZone: 'Europe/London', daysOff: [], version: 0,
  week: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: true, from: '09:00', to: '17:00', from2: null, to2: null })),
  welcome: { isOn: welcome, text: 'Hello' }, away: { isOn: away, text: 'Closed' },
});

describe('a yes that matters', () => {
  it.each<[string, Type, (value: unknown) => object]>([
    ['the risk of a QR code, for a new number', UnofficialConnectDto, (acceptsRisk) => ({ ...CONNECT, acceptsRisk })],
    ['the risk of a QR code, for one that is there', ReconnectDto, (acceptsRisk) => ({ acceptsRisk })],
    ['switching a number on', UpdateWhatsAppNumberDto, (isActive) => ({ isActive })],
    ['letting an agent hand over chats', UpdateMemberPermissionsDto, (canHandOver) => ({ canHandOver })],
    ['sending as advertising', SendApprovedMessageDto, (asAdvertising) => ({ ...APPROVED, asAdvertising })],
    ['working hours', NumberHoursDto, (v) => hours(v, false, false)],
    ['a welcome message', NumberHoursDto, (v) => hours(false, v, false)],
    ['an away message', NumberHoursDto, (v) => hours(false, false, v)],
  ])('is never made from a text or a number: %s', async (_, dto, body) => {
    for (const value of ['false', 'true', 'no', 1]) await expect(check(dto, body(value))).rejects.toThrow('Bad Request');
    await expect(check(dto, body(true))).resolves.toBeDefined();
  });

  it('stays a no when that was sent, and nothing when nothing was', async () => {
    expect(await check(ReconnectDto, { acceptsRisk: false })).toEqual({ acceptsRisk: false });
    expect((await check(ReconnectDto, {})).acceptsRisk).toBeUndefined();
    expect((await check(UpdateWhatsAppNumberDto, { displayName: 'A' })).isActive).toBeUndefined();
    expect((await check(UpdateWhatsAppNumberDto, { isActive: false })).isActive).toBe(false);
    await expect(check(UnofficialConnectDto, { ...CONNECT, acceptsRisk: false })).rejects.toThrow('Bad Request');
  });
});
