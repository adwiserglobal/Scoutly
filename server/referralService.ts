import { appDataRequest, dbValue } from './appDataService.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const APP_URL = String(process.env.APP_URL || 'https://www.scoutly.pro').replace(/\/$/, '');
export const REFERRAL_BONUS_QUERY = '__scoutly_referral_bonus_grant_v1__';

function makeCode(uid: string) {
  let hash = 2166136261;
  for (const char of uid) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  let value = hash >>> 0;
  let code = '';
  for (let i = 0; i < 8; i++) { code += CODE_CHARS[value % CODE_CHARS.length]; value = Math.floor(value / CODE_CHARS.length); }
  return code;
}

export async function getOrCreateReferralProfile(uid: string) {
  const existing = await appDataRequest<any[]>(`referral_profiles?user_uid=eq.${dbValue(uid)}&select=referral_code&limit=1`);
  if (existing[0]) return existing[0];
  await appDataRequest('referral_profiles?on_conflict=user_uid', {
    method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({ user_uid: uid, referral_code: makeCode(uid) }),
  });
  const rows = await appDataRequest<any[]>(`referral_profiles?user_uid=eq.${dbValue(uid)}&select=referral_code&limit=1`);
  if (!rows[0]) throw new Error('Não foi possível criar seu link de indicação.');
  return rows[0];
}

export async function attachReferral(uid: string, rawCode: string) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{8}$/.test(code)) return { attributed: false, reason: 'invalid' };
  const profiles = await appDataRequest<any[]>(`referral_profiles?referral_code=eq.${dbValue(code)}&select=user_uid&limit=1`);
  const referrer = profiles[0]?.user_uid;
  const users = await appDataRequest<any[]>(`app_users?firebase_uid=eq.${dbValue(uid)}&select=created_at&limit=1`);
  const createdAt = users[0]?.created_at ? new Date(users[0].created_at).getTime() : 0;
  if (!createdAt || Date.now() - createdAt > 7 * 86400000) return { attributed: false, reason: 'existing_account' };
  if (!referrer || referrer === uid) return { attributed: false, reason: 'ineligible' };
  const existing = await appDataRequest<any[]>(`referral_attributions?referred_user_uid=eq.${dbValue(uid)}&select=id&limit=1`);
  if (existing.length) return { attributed: false, reason: 'already_attributed' };
  await appDataRequest('referral_attributions', {
    method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({ referred_user_uid: uid, referrer_user_uid: referrer, referral_code: code }),
  });
  return { attributed: true };
}

export async function getReferralDashboard(uid: string) {
  const profile = await getOrCreateReferralProfile(uid);
  const [attributions, commissions] = await Promise.all([
    appDataRequest<any[]>(`referral_attributions?referrer_user_uid=eq.${dbValue(uid)}&select=id,referred_user_uid,status,first_paid_at,created_at&order=created_at.desc&limit=200`),
    appDataRequest<any[]>(`referral_commissions?referrer_user_uid=eq.${dbValue(uid)}&select=id,referred_user_uid,billing_cycle,currency,invoice_paid_amount,commission_amount,status,created_at,paid_at&order=created_at.desc&limit=200`),
  ]);
  const totals = commissions.reduce((a: any, row: any) => { const key = row.status; a[key] = (a[key] || 0) + Number(row.commission_amount || 0); return a; }, {});
  return { code: profile.referral_code, link: `${APP_URL}/?ref=${encodeURIComponent(profile.referral_code)}`, referrals: attributions, commissions, totals };
}

export async function grantReferralBonusCredits(uid: string, workspaceId: string, referredUid: string, invoiceId: string) {
  const bonusBusinessId = `__scoutly_referral_bonus__:${referredUid}`;
  const existing = await appDataRequest<any[]>(`recommendation_events?user_uid=eq.${dbValue(uid)}&event_type=eq.search&query=eq.${dbValue(REFERRAL_BONUS_QUERY)}&business_id=eq.${dbValue(bonusBusinessId)}&select=id&limit=1`);
  if (existing.length) return false;
  await appDataRequest('recommendation_events', {
    method: 'POST', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ user_uid: uid, workspace_id: workspaceId, event_type: 'search', business_id: bonusBusinessId, query: REFERRAL_BONUS_QUERY, metadata: { scoutly_ledger: true, kind: 'referral_bonus_grant', credits: 50, referred_user_uid: referredUid, stripe_invoice_id: invoiceId } }),
  });
  return true;
}

/** Called only for invoice.paid. The invoice ID and cycle constraints make webhook retries idempotent. */
export async function recordReferralInvoicePaid(invoice: any, subscription: any) {
  const subscriptionId = typeof subscription?.id === 'string' ? subscription.id : '';
  if (!subscriptionId) return;
  const subs = await appDataRequest<any[]>(`subscriptions?provider_subscription_id=eq.${dbValue(subscriptionId)}&select=user_uid&limit=1`);
  const referredUid = subs[0]?.user_uid;
  if (!referredUid) return;
  const attributions = await appDataRequest<any[]>(`referral_attributions?referred_user_uid=eq.${dbValue(referredUid)}&status=in.(pending,converted)&select=id,referrer_user_uid,status,first_paid_at&limit=1`);
  const attribution = attributions[0];
  const invoiceId = String(invoice?.id || '');
  if (!attribution || !invoiceId || !['active','trialing'].includes(String(subscription?.status || ''))) return;
  const existing = await appDataRequest<any[]>(`referral_commissions?stripe_invoice_id=eq.${dbValue(invoiceId)}&select=id&limit=1`);
  const previous = await appDataRequest<any[]>(`referral_commissions?attribution_id=eq.${dbValue(attribution.id)}&select=billing_cycle&order=billing_cycle.desc&limit=1`);
  const cycle = Number(previous[0]?.billing_cycle || 0) + 1;
  if (cycle > 3) return;
  const paid = Math.max(0, Number(invoice?.amount_paid || 0));
  const commission = Math.round(paid * 0.30);
  if (!paid || !commission) return;
  if (!existing.length) await appDataRequest('referral_commissions', {
    method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({ attribution_id: attribution.id, referrer_user_uid: attribution.referrer_user_uid, referred_user_uid: referredUid, stripe_invoice_id: invoiceId, stripe_subscription_id: subscriptionId, billing_cycle: cycle, currency: String(invoice?.currency || 'brl'), invoice_paid_amount: paid, commission_amount: commission, status: 'pending' }),
  });
  if (attribution.status === 'pending') {
    await appDataRequest(`referral_attributions?id=eq.${dbValue(attribution.id)}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ status: 'converted', first_paid_at: new Date(Number(invoice?.status_transitions?.paid_at || Date.now()/1000)*1000).toISOString(), stripe_customer_id: typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id || null, stripe_subscription_id: subscriptionId, updated_at: new Date().toISOString() }),
    });
    const workspaces = await appDataRequest<any[]>(`workspaces?owner_uid=eq.${dbValue(attribution.referrer_user_uid)}&select=id&limit=1`);
    if (workspaces[0]?.id) await grantReferralBonusCredits(attribution.referrer_user_uid, workspaces[0].id, referredUid, invoiceId);
  }
}
