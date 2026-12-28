import type { VercelRequest, VercelResponse } from '@vercel/node';
import { appDataRequest, dbValue } from '../server/appData.js';
import { requireInternalStaff, requireRole } from '../server/staffAuth.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const { identity, staff } = await requireInternalStaff(req as any);
    requireRole(staff.role, ['admin']);
    if (req.method === 'GET') {
      const [commissions, attributions] = await Promise.all([
        appDataRequest<any[]>('referral_commissions?select=*&order=created_at.desc&limit=1000'),
        appDataRequest<any[]>('referral_attributions?select=*&order=created_at.desc&limit=1000'),
      ]);
      const uids = [...new Set([...commissions.map(x => x.referrer_user_uid), ...commissions.map(x => x.referred_user_uid), ...attributions.map(x => x.referrer_user_uid), ...attributions.map(x => x.referred_user_uid)].filter(Boolean))];
      const users = uids.length ? await appDataRequest<any[]>(`app_users?firebase_uid=in.(${uids.map(dbValue).join(',')})&select=firebase_uid,email,display_name`) : [];
      const userMap = new Map(users.map(x => [x.firebase_uid, x]));
      return res.status(200).json({
        commissions: commissions.map(row => ({ ...row, referrer: userMap.get(row.referrer_user_uid) || null, referred: userMap.get(row.referred_user_uid) || null })),
        attributions: attributions.map(row => ({ ...row, referrer: userMap.get(row.referrer_user_uid) || null, referred: userMap.get(row.referred_user_uid) || null })),
      });
    }
    if (req.method === 'PATCH') {
      const id = String(req.body?.id || '').trim();
      const payoutReference = String(req.body?.payoutReference || '').trim().slice(0, 120);
      if (!id) return res.status(400).json({ error: 'Comissão inválida.' });
      const rows = await appDataRequest<any[]>(`referral_commissions?id=eq.${dbValue(id)}&select=id,status&limit=1`);
      if (!rows[0]) return res.status(404).json({ error: 'Comissão não encontrada.' });
      if (rows[0].status === 'paid') return res.status(409).json({ error: 'Esta comissão já foi marcada como paga.' });
      const updated = await appDataRequest<any[]>('referral_commissions?id=eq.' + dbValue(id) + '&select=id,status,paid_at,paid_by,payout_reference', {
        method: 'PATCH', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ status: 'paid', paid_at: new Date().toISOString(), paid_by: identity.uid, payout_reference: payoutReference || null }),
      });
      return res.status(200).json({ commission: updated[0] || null });
    }
    res.setHeader('Allow', ['GET', 'PATCH']);
    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (error: any) {
    const status = Number(error?.statusCode || 500);
    console.error('[Internal referrals]', error?.message || error);
    return res.status(status).json({ error: error?.message || 'Não foi possível carregar as indicações.' });
  }
}
