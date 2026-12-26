import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateOrganizationDto } from './dto/organization.dto';

it('refuses a workspace name of only spaces, and takes the spaces off others', () => {
  const read = (name: unknown) => {
    const dto = plainToInstance(UpdateOrganizationDto, { name });
    return { name: dto.name, ok: validateSync(dto).length === 0 };
  };
  expect(read('   ').ok).toBe(false);
  expect(read('  Bright Bikes ')).toEqual({ name: 'Bright Bikes', ok: true });
});
