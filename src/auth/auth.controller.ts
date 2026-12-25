import { Body, Controller, HttpCode, Ip, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from 'src/common/decorators/public.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { AuthLimitGuard } from './auth-limit.guard';
import { AuthService } from './auth.service';
import { PasswordResetService } from './password-reset.service';
import {
  AcceptInviteDto,
  AuthResponseDto,
  ForgotPasswordDto,
  InvitePreviewDto,
  InviteTokenDto,
  LoginDto,
  RefreshDto,
  ResetPasswordDto,
  ResetPreviewDto,
  ResetTokenDto,
  SignupDto,
} from './dto/auth.dto';

@ApiTags('auth')
@Controller('auth')
@UseGuards(AuthLimitGuard)
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly resets: PasswordResetService,
  ) {}

  @Public()
  @Post('signup')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create account and new organization' })
  @ApiOkResponse({ type: AuthResponseDto })
  signup(@Body() dto: SignupDto, @Ip() ip: string): Promise<AuthResponseDto> {
    return this.auth.signup(dto, ip);
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiOkResponse({ type: AuthResponseDto })
  login(@Body() dto: LoginDto, @Ip() ip: string): Promise<AuthResponseDto> {
    return this.auth.login(dto, ip);
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  @ApiOkResponse({ type: AuthResponseDto })
  refresh(@Body() dto: RefreshDto): Promise<AuthResponseDto> {
    return this.auth.refresh(dto.refreshToken);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.auth.logout(user.userId);
  }

  /** What an invite is for, so the person sees it before typing a password. */
  @Public()
  @Post('invite-preview')
  @HttpCode(200)
  @ApiOkResponse({ type: InvitePreviewDto })
  previewInvite(@Body() dto: InviteTokenDto): Promise<InvitePreviewDto> {
    return this.auth.previewInvite(dto.token);
  }

  @Public()
  @Post('accept-invite')
  @HttpCode(200)
  @ApiOkResponse({ type: AuthResponseDto })
  acceptInvite(@Body() dto: AcceptInviteDto, @Ip() ip: string): Promise<AuthResponseDto> {
    return this.auth.acceptInvite(dto, ip);
  }

  /** Same answer whether or not the email has an account. */
  @Public()
  @Post('forgot-password')
  @HttpCode(204)
  async forgotPassword(@Body() dto: ForgotPasswordDto, @Ip() ip: string): Promise<void> {
    await this.resets.request(dto.email, ip);
  }

  /** Whose password a link changes, so a dead link shows before typing a new password. */
  @Public()
  @Post('reset-preview')
  @HttpCode(200)
  @ApiOkResponse({ type: ResetPreviewDto })
  previewReset(@Body() dto: ResetTokenDto): Promise<ResetPreviewDto> {
    return this.resets.preview(dto.token);
  }

  @Public()
  @Post('reset-password')
  @HttpCode(204)
  async resetPassword(@Body() dto: ResetPasswordDto, @Ip() ip: string): Promise<void> {
    await this.resets.reset(dto, ip);
  }
}
