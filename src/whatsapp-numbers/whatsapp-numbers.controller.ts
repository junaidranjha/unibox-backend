import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { EmbeddedSignupService } from './embedded-signup.service';
import { HistorySyncService } from './history-sync.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';
import {
  AssignUsersDto,
  ConnectionStatusDto,
  CreateWhatsAppNumberDto,
  EmbeddedSignupDto,
  HistoryStatusDto,
  ThreeSixtyConnectDto,
  ThreeSixtyOnboardingUrlDto,
  UnofficialConnectDto,
  UnofficialPairingCodeRequestDto,
  UnofficialPairingCodeResponseDto,
  UpdateWhatsAppNumberDto,
  WhatsAppNumberDto,
} from './dto/whatsapp-number.dto';

@ApiTags('whatsapp-numbers')
@Controller('whatsapp-numbers')
export class WhatsAppNumbersController {
  constructor(
    private readonly numbers: WhatsAppNumbersService,
    private readonly embeddedSignup: EmbeddedSignupService,
    private readonly threeSixty: ThreeSixtyDialogOnboardingService,
    private readonly unofficial: UnofficialOnboardingService,
    private readonly history: HistorySyncService,
  ) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<WhatsAppNumberDto[]> {
    return this.numbers.list(user.organizationId);
  }

  @Post()
  @Roles(Role.OWNER, Role.ADMIN)
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateWhatsAppNumberDto,
  ): Promise<WhatsAppNumberDto> {
    return this.numbers.create(user.organizationId, dto);
  }

  @Patch(':id')
  @Roles(Role.OWNER, Role.ADMIN)
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateWhatsAppNumberDto,
  ): Promise<WhatsAppNumberDto> {
    return this.numbers.update(user.organizationId, id, dto);
  }

  @Delete(':id')
  @Roles(Role.OWNER, Role.ADMIN)
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<void> {
    await this.numbers.remove(user.organizationId, id);
  }

  @Post('embedded-signup')
  @Roles(Role.OWNER, Role.ADMIN)
  connectViaEmbeddedSignup(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: EmbeddedSignupDto,
  ): Promise<WhatsAppNumberDto> {
    return this.embeddedSignup.connect({
      organizationId: user.organizationId,
      code: dto.code,
      wabaId: dto.wabaId,
      phoneNumberId: dto.phoneNumberId,
    });
  }

  @Get('360dialog/onboarding-url')
  @Roles(Role.OWNER, Role.ADMIN)
  threeSixtyOnboardingUrl(@Query('redirectUrl') redirectUrl: string): ThreeSixtyOnboardingUrlDto {
    return { url: this.threeSixty.getOnboardingUrl(redirectUrl) };
  }

  @Post('360dialog/connect')
  @Roles(Role.OWNER, Role.ADMIN)
  connectViaThreeSixty(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ThreeSixtyConnectDto,
  ): Promise<WhatsAppNumberDto> {
    return this.threeSixty.connect({
      organizationId: user.organizationId,
      channelId: dto.channelId,
    });
  }

  // ---------- Unofficial (OpenWA gateway) QR / pairing-code onboarding ----------

  /** Create an unofficial number and start a gateway session; poll `GET :id/connection` for the QR. */
  @Post('unofficial/connect')
  @Roles(Role.OWNER, Role.ADMIN)
  connectViaUnofficial(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UnofficialConnectDto,
  ): Promise<WhatsAppNumberDto> {
    return this.unofficial.connect({
      organizationId: user.organizationId,
      displayName: dto.displayName,
      displayPhone: dto.displayPhone,
      engine: dto.engine,
    });
  }

  /** Poll link state: returns the QR to scan while `qr_ready`, and flips the number active on `ready`. */
  @Get(':id/connection')
  @Roles(Role.OWNER, Role.ADMIN)
  unofficialConnectionStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<ConnectionStatusDto> {
    return this.unofficial.getConnectionStatus(user.organizationId, id);
  }

  /** Alternative to QR: request an 8-char pairing code for the given phone number. */
  @Post(':id/pairing-code')
  @Roles(Role.OWNER, Role.ADMIN)
  unofficialPairingCode(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UnofficialPairingCodeRequestDto,
  ): Promise<UnofficialPairingCodeResponseDto> {
    return this.unofficial.requestPairingCode(user.organizationId, id, dto.phoneNumber);
  }

  /** Log the gateway session out and mark the number inactive (re-link required to restore). */
  @Post(':id/disconnect')
  @Roles(Role.OWNER, Role.ADMIN)
  unofficialDisconnect(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<WhatsAppNumberDto> {
    return this.unofficial.disconnect(user.organizationId, id);
  }

  // ---------- Chapter 9: historical chat & message sync ----------

  /** Current backfill state for a number; open to any member of the org. */
  @Get(':id/history-status')
  getHistoryStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<HistoryStatusDto> {
    return this.history.getStatus(user.organizationId, id);
  }

  /**
   * Re-arm a backfill. Allowed when the row is NOT_STARTED, FAILED, or CANCELLED. Rejected when
   * already RUNNING / PENDING / COMPLETE — this is not a refresh endpoint; a completed account's
   * synced history is bounded and re-running it serves no purpose.
   */
  @Post(':id/history-sync')
  @Roles(Role.OWNER, Role.ADMIN)
  startHistorySync(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<HistoryStatusDto> {
    return this.history.rearm(user.organizationId, id);
  }

  /** Cooperative cancel; the worker checks the flag between chats and exits cleanly. */
  @Post(':id/history-sync/cancel')
  @Roles(Role.OWNER, Role.ADMIN)
  cancelHistorySync(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<HistoryStatusDto> {
    return this.history.requestCancel(user.organizationId, id);
  }

  @Put(':id/assignments')
  @Roles(Role.OWNER, Role.ADMIN)
  assign(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: AssignUsersDto,
  ): Promise<WhatsAppNumberDto> {
    return this.numbers.assignUsers(user.organizationId, id, dto);
  }
}
