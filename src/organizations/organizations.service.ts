import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import type { OrganizationDto, UpdateOrganizationDto } from './dto/organization.dto';

@Injectable()
export class OrganizationsService {
  constructor(private readonly prisma: PrismaService) {}

  async getById(organizationId: string): Promise<OrganizationDto> {
    const org = await this.prisma.organization.findUnique({ where: { id: organizationId } });
    if (!org) throw new NotFoundException('Organization not found');
    return { id: org.id, name: org.name, slug: org.slug, createdAt: org.createdAt };
  }

  async update(organizationId: string, dto: UpdateOrganizationDto): Promise<OrganizationDto> {
    const org = await this.prisma.organization.update({
      where: { id: organizationId },
      data: { name: dto.name.trim() },
    });
    return { id: org.id, name: org.name, slug: org.slug, createdAt: org.createdAt };
  }
}
