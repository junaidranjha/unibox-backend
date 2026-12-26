import { Role } from '@prisma/client';
import { RolesGuard } from './roles.guard';

it('says in plain words who may do it', () => {
  const as = (role: Role, required: Role[]) => () =>
    new RolesGuard({ getAllAndOverride: () => required } as never).canActivate({
      getHandler: () => null, getClass: () => null, switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
    } as never);
  expect(as(Role.ADMIN, [Role.OWNER, Role.ADMIN])()).toBe(true);
  expect(as(Role.AGENT, [Role.OWNER, Role.ADMIN])).toThrow('Only owners and admins can do this.');
  expect(as(Role.ADMIN, [Role.OWNER])).toThrow('Only the owner can do this.');
});
