import { Body, Controller, HttpCode, Param, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { NumberHoursDto } from './dto/number-hours.dto';
import { NumberHoursService } from './number-hours.service';

@ApiTags('whatsapp-numbers')
@Controller('whatsapp-numbers')
export class NumberHoursController {
  constructor(private readonly hours: NumberHoursService) {}

  /** All of it at once. 409 when somebody else saved since you read it. Reading: with the numbers. */
  @Put(':id/hours')
  @Roles(Role.OWNER, Role.ADMIN)
  @HttpCode(204)
  save(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: NumberHoursDto): Promise<void> {
    return this.hours.save(user.organizationId, id, dto);
  }
}
