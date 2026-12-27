import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Role, WhatsAppProvider } from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import type { Env } from 'src/config/env.schema';
import { EmbeddedSignupService } from './embedded-signup.service';
import { NumberBlocksService } from './number-blocks.service';
import { NumberOutagesService } from './number-outages.service';
import { NumberTestsService } from './number-tests.service';
import { PhoneAppService } from './phone-app.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { UnofficialOnboardingService } from './unofficial-onboarding.service';
import { UnofficialHistorySyncService } from './unofficial-history-sync.service';
import { NumberDeletedError, WhatsAppNumbersService } from './whatsapp-numbers.service';
import {
  AnswerTestDto,
  GapCheckedDto,
  HideNoticeDto,
  HideQuietDto,
  HideTestDto,
  ListedNumberDto,
  SetCheckerDto,
  TestIdDto,
} from './dto/number-outage.dto';
import {
  AssignUsersDto,
  ConnectionStatusDto,
  CreateWhatsAppNumberDto,
  EmbeddedSignupDto,
  PhoneAppConnectDto,
  ReconnectDto,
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
    private readonly historySync: UnofficialHistorySyncService,
    private readonly phoneApp: PhoneAppService,
    private readonly config: ConfigService<Env, true>,
    private readonly outages: NumberOutagesService,
    private readonly tests: NumberTestsService,
    private readonly blocks: NumberBlocksService,
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthenticatedUser): Promise<ListedNumberDto[]> {
    return this.outages.addTo(user, await this.numbers.list(user));
  }

  /** Close the notice about a number that does not work, or works again. Only for you. */
  @Post(':id/outage/hide')
  hideNotice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: HideNoticeDto,
  ): Promise<void> {
    return this.outages.hide(user, id, dto.outageId, dto.state);
  }

  /** Ask the owners and admins to look at a number that does not work. */
  @Post(':id/outage/ask')
  askToLook(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<void> {
    return this.outages.ask(user, id);
  }

  /** Who looks on the phone for customers who wrote while the number did not work. */
  @Post(':id/outage/checker')
  @Roles(Role.OWNER, Role.ADMIN)
  setChecker(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: SetCheckerDto,
  ): Promise<void> {
    return this.outages.setChecker(user.organizationId, id, dto.outageId, dto.userId);
  }

  @Post(':id/outage/checked')
  @Roles(Role.OWNER, Role.ADMIN)
  setChecked(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: GapCheckedDto,
  ): Promise<void> {
    return this.outages.setChecked(user.organizationId, id, dto.outageId, user.userId);
  }

  /** Ask Meta now whether it lets the number send again. */
  @Post(':id/outage/check')
  @Roles(Role.OWNER, Role.ADMIN)
  checkAgain(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<void> {
    return this.blocks.checkAgain(user.organizationId, id);
  }

  /** Close the notice that nothing arrives, for the rest of the day. Only for you. */
  @Post(':id/quiet/hide')
  hideQuiet(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: HideQuietDto): Promise<void> {
    return this.outages.hideQuiet(user, id, new Date(dto.since));
  }

  /** You have just sent a message to this number from another phone. */
  @Post(':id/test')
  startTest(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string): Promise<void> {
    return this.tests.start(user, id);
  }

  /** What that phone shows beside a message that did not arrive here. */
  @Post(':id/test/answer')
  answerTest(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: AnswerTestDto): Promise<void> {
    return this.tests.answer(user, id, dto.testId, dto.ticks);
  }

  /** Take back "two ticks", right after it. */
  @Post(':id/test/undo')
  undoTest(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: TestIdDto): Promise<void> {
    return this.tests.undo(user, id, dto.testId);
  }

  /** Close a notice about a test. Only for you. */
  @Post(':id/test/hide')
  hideTest(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: HideTestDto): Promise<void> {
    return this.outages.hideTest(user, id, dto.testId, dto.notice);
  }

  @Post()
  @Roles(Role.OWNER, Role.ADMIN)
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateWhatsAppNumberDto,
  ): Promise<WhatsAppNumberDto> {
    if (!this.config.get('META_DETAILS_ENABLED', { infer: true })) {
      throw new ServiceUnavailableException('Adding a number with Meta details is not available');
    }
    return this.stopIfDeleted(this.numbers.connectMeta(user.organizationId, dto));
  }

  /** Its messages must not keep coming when somebody deleted the number while Meta was asked for them. */
  private async stopIfDeleted<T>(asking: Promise<T>): Promise<T> {
    try {
      return await asking;
    } catch (err) {
      if (err instanceof NumberDeletedError) await this.phoneApp.stopAfterDelete([err.number]);
      throw err;
    }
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
    // Unlink at the provider first; once the row is gone we no longer have its session or token.
    const number = await this.numbers.getEntity(user.organizationId, id);
    await this.unofficial.logoutBeforeDelete(user.organizationId, id);
    await this.phoneApp.stopBeforeDelete(user.organizationId, id);
    await this.numbers.remove(user.organizationId, id);
    await this.phoneApp.stopAfterDelete([number]);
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

  /** Connect a number that stays in the WhatsApp Business app on a phone, or connect it again. */
  @Post('phone-app/connect')
  @Roles(Role.OWNER, Role.ADMIN)
  connectPhoneApp(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: PhoneAppConnectDto,
  ): Promise<WhatsAppNumberDto> {
    return this.phoneApp.connect({ organizationId: user.organizationId, userId: user.userId, ...dto });
  }

  @Get('360dialog/onboarding-url')
  @Roles(Role.OWNER, Role.ADMIN)
  threeSixtyOnboardingUrl(
    @CurrentUser() user: AuthenticatedUser,
    @Query('redirectUrl') redirectUrl: string,
  ): ThreeSixtyOnboardingUrlDto {
    return { url: this.threeSixty.getOnboardingUrl(user.organizationId, redirectUrl) };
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
      riskAcceptedById: user.userId,
    });
  }

  /** Poll link state: returns the QR to scan while `qr_ready`, and marks the number connected on `ready`. */
  @Get(':id/connection')
  @Roles(Role.OWNER, Role.ADMIN)
  async unofficialConnectionStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<ConnectionStatusDto> {
    this.unofficial.assertEnabled();
    await this.numbers.checkQrRisk(user, id);
    return this.unofficial.getConnectionStatus(user.organizationId, id);
  }

  /**
   * Link a dropped or unfinished number again and keep its chats. Poll `GET :id/connection` after
   * this for the QR code; it may also reconnect without one. For a number used next to the phone app,
   * `signup_required` means that the customer has to go through Meta's signup again. For one with typed-in
   * Meta details this asks Meta once more for its messages, and `problem` says what is in the way.
   */
  @Post(':id/reconnect')
  @Roles(Role.OWNER, Role.ADMIN)
  async reconnect(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: ReconnectDto,
  ): Promise<ConnectionStatusDto> {
    const { onPhoneApp, provider } = await this.numbers.getEntity(user.organizationId, id);
    if (onPhoneApp) {
      const connected = await this.phoneApp.reconnect(user.organizationId, id);
      return { status: connected ? 'ready' : 'signup_required', connected };
    }
    if (provider === WhatsAppProvider.META) {
      const problem = await this.stopIfDeleted(this.numbers.receiveFromMeta(user.organizationId, id));
      return problem ? { status: 'not_receiving', connected: false, problem } : { status: 'ready', connected: true };
    }
    this.unofficial.assertEnabled();
    await this.numbers.checkQrRisk(user, id, dto.acceptsRisk);
    await this.numbers.takeOutage(id, user.userId);
    const status = await this.unofficial.reconnect(user.organizationId, id);
    if (status.connected) await this.numbers.confirmLink(user.organizationId, id);
    return status;
  }

  /** Alternative to QR: request an 8-char pairing code for the given phone number. */
  @Post(':id/pairing-code')
  @Roles(Role.OWNER, Role.ADMIN)
  async unofficialPairingCode(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UnofficialPairingCodeRequestDto,
  ): Promise<UnofficialPairingCodeResponseDto> {
    this.unofficial.assertEnabled();
    await this.numbers.checkQrRisk(user, id);
    return this.unofficial.requestPairingCode(user.organizationId, id, dto.phoneNumber);
  }

  /** Unlink the number and mark it not connected. Its chats stay, and so does WhatsApp on the phone. */
  @Post(':id/disconnect')
  @Roles(Role.OWNER, Role.ADMIN)
  async disconnect(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<WhatsAppNumberDto> {
    if ((await this.numbers.getEntity(user.organizationId, id)).onPhoneApp) {
      return this.phoneApp.disconnect(user.organizationId, id);
    }
    return this.unofficial.disconnect(user.organizationId, id);
  }

  /**
   * Backfill this number's previous chats from the gateway. With many chats this takes a while, so
   * it runs in the background and returns immediately; imported conversations stream into the inbox.
   */
  @Post(':id/sync-history')
  @Roles(Role.OWNER, Role.ADMIN)
  async unofficialSyncHistory(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<{ started: true }> {
    await this.historySync.syncInBackground(user.organizationId, id);
    return { started: true };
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
