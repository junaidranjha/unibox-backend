import { Logger } from '@nestjs/common';
import { PasswordResetProcessor } from './password-reset.processor';

it('says that a mail did not go out, without the address the server repeats', () => {
  const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  const refused = Object.assign(new Error('Recipient refused: 550 nobody@example.test'), { responseCode: 550 });
  const job = { data: { kind: 'password-reset', email: 'nobody@example.test' }, attemptsMade: 1, opts: { attempts: 3 } };
  new PasswordResetProcessor({} as never).onFailed(job as never, refused);
  expect(error.mock.calls).toEqual([['Mail "password-reset" not sent (try 1 of 3): 550']]);
});
