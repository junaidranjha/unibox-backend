import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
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
}
