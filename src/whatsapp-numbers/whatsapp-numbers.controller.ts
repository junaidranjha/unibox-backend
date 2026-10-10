import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { EmbeddedSignupService } from './embedded-signup.service';
import { ThreeSixtyDialogOnboardingService } from './threesixty-dialog-onboarding.service';
import { WhatsAppNumbersService } from './whatsapp-numbers.service';
import {
  AssignUsersDto,
  CreateWhatsAppNumberDto,
  EmbeddedSignupDto,
  ThreeSixtyConnectDto,
  ThreeSixtyOnboardingUrlDto,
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
