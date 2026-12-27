import { Body, Controller, Get, HttpCode, Patch, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { MyFirstStepsDto, UpdateFirstStepsDto, WorksAloneDto } from './dto/first-steps.dto';
import { FirstStepsService } from './first-steps.service';

@ApiTags('first-steps')
@Controller('me/first-steps')
export class FirstStepsController {
  constructor(private readonly steps: FirstStepsService) {}

  @Get()
  get(@CurrentUser() user: AuthenticatedUser): Promise<MyFirstStepsDto> {
    return this.steps.get(user);
  }

  /** Hide them, show them again, or end them. Only for you. */
  @Patch()
  @HttpCode(204)
  update(@CurrentUser() user: AuthenticatedUser, @Body() { state }: UpdateFirstStepsDto): Promise<void> {
    return this.steps.update(user, state);
  }

  /** "I work alone", for the whole workspace. */
  @Put('works-alone')
  @Roles(Role.OWNER, Role.ADMIN)
  @HttpCode(204)
  setWorksAlone(@CurrentUser() user: AuthenticatedUser, @Body() { worksAlone }: WorksAloneDto): Promise<void> {
    return this.steps.setWorksAlone(user.organizationId, worksAlone);
  }
}
