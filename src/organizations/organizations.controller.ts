import { Body, Controller, Get, HttpCode, Ip, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { ConfirmPasswordDto } from 'src/auth/dto/auth.dto';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { Roles } from 'src/common/decorators/roles.decorator';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { OrganizationsService } from './organizations.service';
import { OrganizationDto, UpdateOrganizationDto } from './dto/organization.dto';

@ApiTags('organization')
@Controller('organization')
export class OrganizationsController {
  constructor(private readonly orgs: OrganizationsService) {}

  @Get()
  get(@CurrentUser() user: AuthenticatedUser): Promise<OrganizationDto> {
    return this.orgs.getById(user.organizationId);
  }

  @Patch()
  @Roles(Role.OWNER, Role.ADMIN)
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateOrganizationDto,
  ): Promise<OrganizationDto> {
    return this.orgs.update(user.organizationId, dto);
  }

  /** Permanently deletes everything in the workspace. A POST, because it needs the password. */
  @Post('delete')
  @HttpCode(204)
  @Roles(Role.OWNER)
  async delete(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ConfirmPasswordDto,
    @Ip() ip: string,
  ): Promise<void> {
    await this.orgs.delete(user, dto.password, ip);
  }
}
