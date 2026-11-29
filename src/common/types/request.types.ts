import { Role } from '@prisma/client';
import type { Request } from 'express';

export interface AuthenticatedUser {
  userId: string;
  email: string;
  organizationId: string;
  role: Role;
  membershipId: string;
}

export interface AuthenticatedRequest extends Request {
  user: AuthenticatedUser;
}
