import { Body, Controller, Get, HttpCode, Patch, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { AlertsService } from './alerts.service';
import { AlertsDto, SaveNumberAlertsDto, UpdateAlertsDto } from './dto/alerts.dto';

/** Everybody's own alerts. Nobody can read or change those of somebody else. */
@ApiTags('alerts')
@Controller('me/alerts')
export class AlertsController {
  constructor(private readonly alerts: AlertsService) {}

  @Get()
  get(@CurrentUser() user: AuthenticatedUser): Promise<AlertsDto> {
    return this.alerts.get(user);
  }

  @Patch()
  @HttpCode(204)
  async update(@CurrentUser() user: AuthenticatedUser, @Body() dto: UpdateAlertsDto): Promise<void> {
    await this.alerts.update(user, dto.emailAfter);
  }

  /** One number, or many at once: the same for all, or back to what they were. */
  @Put('numbers')
  @HttpCode(204)
  async saveNumbers(@CurrentUser() user: AuthenticatedUser, @Body() dto: SaveNumberAlertsDto): Promise<void> {
    await this.alerts.saveNumbers(user, dto.numbers);
  }
}
