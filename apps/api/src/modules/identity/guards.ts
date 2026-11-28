import type { FastifyRequest } from 'fastify';
import { forbidden, hasPermission, unauthorized } from '@crm/shared';

export async function authenticate(req: FastifyRequest): Promise<void> {
  try {
    await req.jwtVerify();
  } catch {
    throw unauthorized();
  }
}

export const requirePerm = (perm: string) => async (req: FastifyRequest): Promise<void> => {
  await authenticate(req);
  if (!hasPermission(req.user.perms, perm)) throw forbidden();
};
