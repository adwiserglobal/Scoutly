import { appDataRequest, dbValue } from './appDataService.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const APP_URL = String(process.env.APP_URL || 'https://www.scoutly.pro').replace(/\/$/, '');

function makeCode(uid: string) {
  // Stable, non-secret referral identifier. Random suffix prevents exposing a UID.
  let hash = 2166136261;
  for (const char of uid) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  let value = hash >>> 0;
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += CODE_CHARS[value % CODE_CHARS.length];
    value = Math.floor(value / CODE_CHARS.length);
  }
  return code;
}

export async function getOrCreateReferralProfile(uid: string) {
  const existing = await appDataRequest<any[]>(
    `referral_profiles?user_uid=eq.${dbValue(uid)}&select=referral_code&limit=1`
  );
  if (existing[0]) return existing[0];
  const code = makeCode(uid);
  const inserted = await appDataRequest<any[]>(
    'referral_profiles?on_conflict=user_uid&select=referral_code',
    { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify({ user_uid: uid, referral_code: code }) }
  );
  if (inserted[0]) return inserted[0];
  const retry = await appDataRequest<any[]>(
    `referral_profiles?user_uid=eq.${dbValue(uid)}&select=referral_code&limit=1`
  );
  if (!retry[0]) throw new Error('Não foi possível criar seu link de indicação.');
  return retry[0];
}

export async function attachReferral(uid: string, rawCode: string) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{8}$/.test(code)) throw Object.assign(new Error('Código de indicação inválido.'), { statusCode: 400 });
  const profiles = await appDataRequest<any[]>(
    `referral_profiles?referral_code=eq.${dbValue(code)}&select=user_uid,referral_code&limit=1`
  );
  const profile = profiles[0];
  if (!profile) throw Object.assign(new Error('Link de indicação não encontrado.'), { statusCode: 404 });
  if (profile.user_uid === uid) throw Object.assign(new Error('Você não pode usar seu próprio link.'), { statusCode: 400 });
  const existing = await appDataRequest<any[]>(
    `referral_attributions?referred_user_uid=eq.${dbValue(uid)}&select=id&limit=1`
  );
  if (existing.length) return { attributed: false, alreadyAttributed: true };
  await appDataRequest('referral_attributions', {
    method: 'POST', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ referred_user_uid: uid, referrer_user_uid: profile.user_uid, referral_code: code })
  });
  return { attributed: true };
}

export async function getReferralDashboard(uid: string) {
  const profile = await getOrCreateReferralProfile(uid);
  const [attributions, commissions] = await Promise.all([
    appDataRequest<any[]>(`referral_attributions?referrer_user_uid=eq.${dbValue(uid)}&select=id,referred_user_uid,status,first_paid_at,created_at&order=created_at.desc&limit=200`),
    appDataRequest<any[]>(`referral_commissions?referrer_user_uid=eq.${dbValue(uid)}&select=id,referred_user_uid,billing_cycle,currency,invoice_paid_amount,commission_amount,status,created_at,paid_at&order=created_at.desc&limit=200`)
  ]);
  return {
    code: profile.referral_code,
    link: `${APP_URL}/?ref=${encodeURIComponent(profile.referral_code)}`,
    referrals: attributions,
    commissions,
    totals: commissions.reduce((acc: any, row: any) => {
      acc[row.status] = (acc[row.status] || 0) + Number(row.commission_amount || 0);
      return acc;
    }, {})
  };
}

/** Called only after Stripe invoice.paid. Invoice ID uniqueness makes retries safe. */
export async function recordReferralInvoicePaid(invoice: any, subscription: any) {
  const subscriptionId = typeof subscription?.id === 'string' ? subscription.id : '';
  const customerId = typeof subscription?.customer === 'string' ? subscription.customer : subscription?.customer?.id;
  if (!subscriptionId || !customerId) return;
  const subs = await appDataRequest<any[]>(
    `subscriptions?provider_subscription_id=eq.${dbValue(subscriptionId)}&select=user_uid&limit=1`
  );
  const referredUid = subs[0]?.user_uid;
  if (!referredUid) return;
  const attributions = await appDataRequest<any[]>(
    `referral_attributions?referred_user_uid=eq.${dbValue(referredUid)}&status=in.(pending,converted)&select=id,referrer_user_uid,status,first_paid_at&limit=1`
  );
  const attribution = attributions[0];
  if (!attribution) return;
  const invoiceId = String(invoice?.id || '');
  if (!invoiceId) return;
  const existing = await appDataRequest<any[]>(
    `referral_commissions?stripe_invoice_id=eq.${dbValue(invoiceId)}&select=id&limit=1`
  );
  if (existing.length) return;
  const paidAt = new Date(Number(invoice?.status_transitions?.paid_at || Date.now() / 1000) * 1000).toISOString();
  const firstPaidAt = attribution.first_paid_at ? new Date(attribution.first_paid_at) : new Date(paidAt);
  const cycle = Math.max(1, Math.floor((new Date(paidAt).getTime() - firstPaidAt.getTime()) / (30 * 86400000)) + 1);
  if (cycle > 3 || !['active','trialing'].includes(String(subscription?.status || ''))) return;
  const paid = Math.max(0, Number(invoice?.amount_paid || 0));
  const commission = Math.floor(paid * 0.30);
  if (paid <= 0 || commission <= 0) return;
  await appDataRequest('referral_commissions', {
    method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({
      attribution_id: attribution.id, referrer_user_uid: attribution.referrer_user_uid,
      referred_user_uid: referredUid, stripe_invoice_id: invoiceId,
      stripe_subscription_id: subscriptionId, billing_cycle: cycle,
      currency: String(invoice?.currency || 'brl'), invoice_paid_amount: paid,
      commission_amount: commission, status: 'pending'
    })
  });
  if (attribution.status === 'pending') {
    await appDataRequest(`referral_attributions?id=eq.${dbValue(attribution.id)}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ status: 'converted', first_paid_at: paidAt, stripe_customer_id: customerId, stripe_subscription_id: subscriptionId, updated_at: new Date().toISOString() })
    });
    const workspaces = await appDataRequest<any[]>(
      `workspaces?owner_uid=eq.${dbValue(attribution.referrer_user_uid)}&select=id&limit=1`
    );
    if (workspaces[0]?.id) {
      await appDataRequest('recommendation_events', {
        method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({
          user_uid: attribution.referrer_user_uid, workspace_id: workspaces[0].id,
          event_type: 'search', business_id: '__scoutly_referral_reward__',
          query: '__scoutly_referral_50_credit_grant_v1__',
          metadata: { scoutly_ledger: true, kind: 'referral_reward', credits: 50, referred_user_uid: referredUid, stripe_invoice_id: invoiceId }
        })
      });
    }
  }
}
