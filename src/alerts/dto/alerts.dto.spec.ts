import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SaveNumberAlertsDto, UpdateAlertsDto } from './alerts.dto';

const day = { day: 1, all: false, until: '08:00', from: '20:00', to: '08:00' };
const number = { whatsappNumberId: 'n1', sound: true, popup: false, email: true, quiet: 'DAYS', quietDays: [day] };
const problems = async (numbers: unknown) =>
  (await validate(plainToInstance(SaveNumberAlertsDto, { numbers }), { whitelist: true, forbidNonWhitelisted: true })).length;

it('takes what the screen can send', async () => {
  expect(await problems([number, { ...number, whatsappNumberId: 'n2', quiet: 'NEVER', quietDays: [] }])).toBe(0);
  expect(await problems([{ ...number, quiet: 'CLOSED', quietDays: [] }])).toBe(0);
});

it.each([
  ['no numbers', []],
  ['a sound that is neither on nor off', [{ ...number, sound: 'loud' }]],
  ['the same number twice', [number, number]],
  ['quiet at a time that does not exist', [{ ...number, quiet: 'SOMETIMES' }]],
  ['a day twice', [{ ...number, quietDays: [day, day] }]],
  ['an eighth day', [{ ...number, quietDays: [{ ...day, day: 7 }] }]],
  ['half a time', [{ ...number, quietDays: [{ ...day, from: '8:00' }] }]],
  ['24 o’clock', [{ ...number, quietDays: [{ ...day, to: '24:00' }] }]],
  ['a day without a time', [{ ...number, quietDays: [{ day: 1, all: true }] }]],
  ['something unknown', [{ ...number, quietDays: [{ ...day, note: 'x' }] }]],
  ['a list of numbers inside the list', [[number]]],
  ['a list of days inside the list', [{ ...number, quietDays: [[day]] }]],
  ['something else than days', [{ ...number, quietDays: [null] }]],
])('refuses %s', async (_, numbers) => expect(await problems(numbers)).toBe(1));

it('lets people choose 15, 30 or 60 minutes', async () => {
  const count = async (emailAfter: unknown) => (await validate(plainToInstance(UpdateAlertsDto, { emailAfter }))).length;
  expect(await Promise.all([15, 30, 60, 1, 45, undefined].map(count))).toEqual([0, 0, 0, 1, 1, 0]); // or to change something else
});
