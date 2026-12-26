import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthService } from 'src/auth/auth.service';
import { SessionEventsService } from 'src/common/session-events/session-events.service';
import type { AuthenticatedUser } from 'src/common/types/request.types';
import { FileCleanupService } from 'src/media/file-cleanup.service';
import { DELETE_TX, retryDeadlock } from 'src/prisma/delete-transaction';
import { PrismaService } from 'src/prisma/prisma.service';
import { closeAccount, forgetClosedAccounts } from 'src/users/close-account';
import { PhoneAppService } from 'src/whatsapp-numbers/phone-app.service';
import { UnofficialOnboardingService } from 'src/whatsapp-numbers/unofficial-onboarding.service';
import type { OrganizationDto, UpdateOrganizationDto } from './dto/organization.dto';

@Injectable()
export class OrganizationsService {
  private readonly logger = new Logger(OrganizationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly unofficial: UnofficialOnboardingService,
    private readonly files: FileCleanupService,
    private readonly sessionEvents: SessionEventsService,
    private readonly phoneApp: PhoneAppService,
  ) {}

  async getById(organizationId: string): Promise<OrganizationDto> {
    const org = await this.prisma.organization.findUnique({ where: { id: organizationId } });
    if (!org) throw new NotFoundException('Organization not found');
    return { id: org.id, name: org.name, slug: org.slug, createdAt: org.createdAt };
  }

  async update(organizationId: string, dto: UpdateOrganizationDto): Promise<OrganizationDto> {
    const org = await this.prisma.organization.update({
      where: { id: organizationId },
      data: { name: dto.name },
    });
    return { id: org.id, name: org.name, slug: org.slug, createdAt: org.createdAt };
  }

  /**
   * Deletes the workspace with everything in it, and the accounts of members who have no other
   * workspace.
   */
  async delete(owner: AuthenticatedUser, password: string, ip: string): Promise<void> {
    await this.auth.confirmPassword(owner, password, ip);
    const { organizationId } = owner;

    // Unlink the phones first; once the rows are gone we no longer know their sessions and tokens.
    const numbers = await this.prisma.whatsAppNumber.findMany({ where: { organizationId } });
    await Promise.all([
      Promise.allSettled(numbers.map((n) => this.unofficial.logoutBeforeDelete(organizationId, n.id))),
      this.phoneApp.stopAllBeforeDelete(organizationId), // only fails when our own database does
    ]);

    const members = await retryDeadlock(() =>
      this.prisma.$transaction(async (tx) => {
        // Every new row of the workspace needs this one, so nothing can be added from here on.
        await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`;
        await this.files.markChats(tx, Prisma.sql`"organizationId" = ${organizationId}`);
        const memberships = await tx.membership.findMany({
          where: { organizationId },
          select: { userId: true },
          orderBy: { userId: 'asc' }, // the same order everywhere, so two deletes cannot block each other
        });
        await tx.organization.deleteMany({ where: { id: organizationId } }); // fine if already gone
        for (const { userId } of memberships) await closeAccount(tx, userId);
        await forgetClosedAccounts(tx);
        return memberships;
      }, DELETE_TX),
    );
    for (const { userId } of members) this.sessionEvents.revoke({ userId, organizationId, workspaceDeleted: true });
    await this.files.start();
    await this.phoneApp.stopAfterDelete(numbers);
    this.logger.log(`Workspace ${organizationId} was deleted by its owner`);
  }
}
