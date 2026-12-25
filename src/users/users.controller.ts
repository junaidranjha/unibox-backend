import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { UsersService } from './users.service';
import {
  CreatedInviteDto,
  InviteDto,
  InviteMemberDto,
  MemberDto,
  UpdateMemberPermissionsDto,
  UpdateMemberRoleDto,
  UpdateProfileDto,
} from './dto/user.dto';

@ApiTags('users')
@Controller()
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get('me')
  me(@CurrentUser() user: AuthenticatedUser): Promise<MemberDto> {
    return this.users.getMe(user);
  }

  @Patch('me')
  updateMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateProfileDto,
  ): Promise<MemberDto> {
    return this.users.updateProfile(user, dto);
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
