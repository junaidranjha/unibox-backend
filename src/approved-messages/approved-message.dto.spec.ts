import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateApprovedMessageDto } from './approved-message.dto';

it('takes only a purpose we know for a new message, or none', () => {
  const isTaken = (more: object): boolean => {
    const body = { wabaId: '1', name: 'Reminder', text: 'Hello there, see you soon.', language: 'en', examples: {}, ...more };
    const dto = plainToInstance(CreateApprovedMessageDto, body);
    return validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).length === 0;
  };
  for (const purpose of ['ASKED_US', 'FIRST_MESSAGE', 'ASK_NUMBER', null, undefined]) expect(isTaken({ purpose })).toBe(true);
  for (const purpose of ['', 'MARKETING', 'ask_number', 'constructor', true, 0, ['ASK_NUMBER'], { equals: 'ASK_NUMBER' }]) {
    expect(isTaken({ purpose })).toBe(false);
  }
  expect(isTaken({ category: 'MARKETING' })).toBe(false);
});
