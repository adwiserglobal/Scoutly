import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireFirebaseIdentity } from '../server/firebaseTokenService.js';
import { attachReferral, getReferralDashboard } from '../server/referralService.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', ['GET', 'POST']);
      return res.status(405).json({ error: 'Method Not Allowed' });
    }
    const identity = await requireFirebaseIdentity(req as any);
    if (req.method === 'GET') return res.status(200).json(await getReferralDashboard(identity.uid));
    const result = await attachReferral(identity.uid, String(req.body?.code || ''));
    return res.status(200).json(result);
  } catch (error: any) {
    const status = Number(error?.statusCode || 500);
    console.error('[Referrals]', error?.message || error);
    return res.status(status).json({ error: error?.message || 'Não foi possível carregar as indicações.' });
  }
}
