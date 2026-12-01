import type { VercelRequest, VercelResponse } from '@vercel/node';
import { identityPassHandler } from '../server/identityPassService.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  return identityPassHandler(req as any, res as any);
}
