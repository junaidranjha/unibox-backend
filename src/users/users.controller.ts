import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { ConfirmPasswordDto } from 'src/auth/dto/auth.dto';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { EmailAddressService } from 'src/auth/email-address.service';
import { UsersService } from './users.service';
import {
  ActivityDto,
  CreatedInviteDto,
  InviteDto,
  InviteMemberDto,
  MeDto,
  MemberDto,
  UpdateMemberPermissionsDto,
  UpdateMemberRoleDto,
  UpdateProfileDto,
} from './dto/user.dto';

@ApiTags('users')
@Controller()
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly addresses: EmailAddressService,
  ) {}

  @Get('me')
  me(@CurrentUser() user: AuthenticatedUser): Promise<MeDto> {
    return this.users.getMe(user);
  }

  @Patch('me')
  updateMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateProfileDto,
  ): Promise<MeDto> {
    return this.users.updateProfile(user, dto);
  }

  /** After a real click or key, once a minute at most. So we know who is away, over all their devices. */
  @Post('me/activity')
  @HttpCode(204)
  async activity(@CurrentUser() user: AuthenticatedUser, @Body() dto: ActivityDto): Promise<void> {
    await this.users.noteActivity(user, dto.timeZone);
  }

  /** Email yourself a link that confirms your address. */
  @Post('me/confirm-email')
  @HttpCode(204)
  async sendEmailLink(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.addresses.sendLink(user.userId);
  }

  /** Permanently deletes your own account. A POST, because it needs the password. */
  @Post('me/delete')
  @HttpCode(204)
  async deleteMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ConfirmPasswordDto,
    @Ip() ip: string,
  ): Promise<void> {
    await this.users.deleteMe(user, dto.password, ip);
  }

  @Get('members')
  listMembers(@CurrentUser() user: AuthenticatedUser): Promise<MemberDto[]> {
    return this.users.listMembers(user.organizationId);
  }

  @Patch('members/:id/role')
  @Roles(Role.OWNER, Role.ADMIN)
  updateRole(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') membershipId: string,
    @Body() dto: UpdateMemberRoleDto,
  ): Promise<MemberDto> {
    return this.users.updateRole(user, membershipId, dto);
  }

  @Patch('members/:id/permissions')
  @Roles(Role.OWNER, Role.ADMIN)
  updatePermissions(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') membershipId: string,
    @Body() dto: UpdateMemberPermissionsDto,
  ): Promise<MemberDto> {
    return this.users.updatePermissions(user, membershipId, dto);
  }

  @Delete('members/:id')
  @Roles(Role.OWNER, Role.ADMIN)
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') membershipId: string,
  ): Promise<void> {
    await this.users.removeMember(user, membershipId);
  }

  @Post('invites')
  @Roles(Role.OWNER, Role.ADMIN)
  invite(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: InviteMemberDto,
  ): Promise<CreatedInviteDto> {
    return this.users.invite(user, dto);
  }

  @Get('invites')
  @Roles(Role.OWNER, Role.ADMIN)
  listInvites(@CurrentUser() user: AuthenticatedUser): Promise<InviteDto[]> {
    return this.users.listInvites(user.organizationId);
  }

  @Delete('invites/:id')
  @Roles(Role.OWNER, Role.ADMIN)
  async revokeInvite(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') inviteId: string,
  ): Promise<void> {
    await this.users.revokeInvite(user.organizationId, inviteId);
  }
}
