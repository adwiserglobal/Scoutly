import { createHmac, timingSafeEqual } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { appDataRequest, dbValue, ensureAppUser, incrementUsage } from '../server/appDataService.js';
import { requireFirebaseIdentity } from '../server/firebaseTokenService.js';
import { identityPassHandler } from '../server/identityPassService.js';
import { confirmStripeCheckoutSession, createStripeBillingPortal, refreshStripeSubscriptionForUser } from '../server/stripeBillingService.js';
import { consumeBusinessCredit, getCreditStatus, hasBusinessUnlockAccess, grantProEmailCampaignBonusCredits } from '../server/entitlementService.js';
import { getSubscriptionAccess } from '../server/subscriptionAccessService.js';
import { unsealBusinessContacts } from '../server/businessSealService.js';
import { getUserProfile, saveUserProfileData } from '../server/userProfileService.js';
import { saveBusinessFeedback } from '../server/businessFeedbackService.js';
import { getFlightStatus, startFlight, tickFlight } from '../server/flightService.js';
import { getChestDeck, openChest } from '../server/chestService.js';
import { getNotificationPrefs, saveNotificationPrefs } from '../server/notificationPrefsService.js';
import { createAlert, deleteAlert, listAlerts, runAlertsCron, updateAlert } from '../server/searchAlertsService.js';
import { assertFeatureEnabled } from '../server/accountAdminService.js';
import { attachReferral } from '../server/referralService.js';
import {
  acceptInvite, assertCanManageBilling, createInvite, getTeamContext, getTeamOverview, leaveTeam, previewInvite, removeMember, setMemberAdmin, renewInvite,
  revokeInvite, setExtraSeats, setPipelineMode,
} from '../server/teamService.js';
import { getWorkspaceInsights } from '../server/workspaceInsightsService.js';
import {
  changeDemoSiteStyle, checkDemoSlug, createOrRegenerateDemoSite, deleteDemoSite, discardDemoDraft, getDemoDraft, getDemoSiteForBusiness,
  publishDemoDraft, renameDemoSite, renderPublicDemoSite, saveDemoDraft, setDemoLogo,
} from '../server/demoSiteService.js';
import { DEMO_CSP, renderDemoNotFound } from '../shared/demoSite/render.js';

const LEAD_STATUSES = new Set([
  'NOVO',
  'CONTATADO',
  'EM_NEGOCIACAO',
  'FECHADO',
  'PERDIDO',
  'ARQUIVADO',
]);

const RECOMMENDATION_EVENTS = new Set([
  'search',
  'favorite_add',
  'favorite_remove',
  'pipeline_add',
  'pipeline_remove',
  'whatsapp_click',
]);

const BILLING_EVENT_QUERIES: Record<string, string> = {
  plans_view: '__scoutly_billing_plans_view_v1__',
  checkout_started: '__scoutly_billing_checkout_started_v1__',
  checkout_completed: '__scoutly_billing_checkout_completed_v1__',
  checkout_cancelled: '__scoutly_billing_checkout_cancelled_v1__',
};

async function recordBillingEvent(
  userUid: string,
  workspaceId: string,
  eventName: keyof typeof BILLING_EVENT_QUERIES,
  plan?: string | null,
) {
  try {
    await appDataRequest('recommendation_events', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        user_uid: userUid,
        workspace_id: workspaceId,
        event_type: 'search',
        query: BILLING_EVENT_QUERIES[eventName],
        metadata: {
          kind: 'billing_funnel',
          event: eventName,
          plan: ['go', 'pro', 'agency'].includes(String(plan || '').toLowerCase())
            ? String(plan).toLowerCase()
            : null,
        },
      }),
    });
  } catch (error: any) {
    // Billing analytics must never interrupt checkout or access to the product.
    console.warn('[Billing analytics] event could not be recorded:', error?.message || error);
  }
}

async function getActiveRoute(userUid: string) {
  const rows = await appDataRequest<Array<{ id: string }>>(
    `visit_routes?user_uid=eq.${dbValue(userUid)}&is_active=eq.true&select=id&order=updated_at.desc&limit=1`
  );
  return rows[0] || null;
}

async function createActiveRoute(userUid: string, workspaceId: string) {
  const rows = await appDataRequest<Array<{ id: string }>>('visit_routes?select=id', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      user_uid: userUid,
      workspace_id: workspaceId,
      name: 'Rota de visitas',
      is_active: true,
    }),
  });
  return rows[0] || null;
}

async function bootstrap(userUid: string, workspaceId: string) {
  const subscriptionAccess = await getSubscriptionAccess(userUid);
  const route = await getActiveRoute(userUid);
  const team = await getTeamContext(userUid).catch(() => null);

  const [
    leadRows,
    favoriteRows,
    settingsRows,
    eventRows,
    recentRows,
    subscriptionRows,
    usageRows,
    profileRows,
    routeStops,
    access,
  ] = await Promise.all([
    appDataRequest<any[]>(
      team?.pipelineMode === 'shared'
        ? `user_leads?or=(workspace_id.eq.${dbValue(team.workspaceId)},user_uid.eq.${dbValue(userUid)})&select=user_uid,business_id,status,notes,business_snapshot,updated_at&order=updated_at.desc`
        : `user_leads?user_uid=eq.${dbValue(userUid)}&select=user_uid,business_id,status,notes,business_snapshot,updated_at`
    ),
    appDataRequest<any[]>(
      `favorites?user_uid=eq.${dbValue(userUid)}&select=business_id,category,business_snapshot,created_at`
    ),
    appDataRequest<any[]>(
      `user_settings?user_uid=eq.${dbValue(userUid)}&select=auto_enrich,results_batch_size,updated_at&limit=1`
    ),
    appDataRequest<any[]>(
      `recommendation_events?user_uid=eq.${dbValue(userUid)}&event_type=in.(search,favorite_add,favorite_remove,pipeline_add,pipeline_remove,whatsapp_click)&or=(event_type.neq.search,query.not.like.__scoutly_credit_*)&created_at=gte.${dbValue(new Date(Date.now() - 180 * 86_400_000).toISOString())}&select=id,event_type,business_id,category,query,location,metadata,created_at&order=created_at.desc&limit=400`
    ),
    appDataRequest<any[]>(
      `recent_businesses?user_uid=eq.${dbValue(userUid)}&select=business_id,business_snapshot,viewed_at&order=viewed_at.desc&limit=30`
    ),
    appDataRequest<any[]>(
      `subscriptions?user_uid=eq.${dbValue(userUid)}&select=plan,status,current_period_start,current_period_end,cancel_at_period_end&limit=1`
    ),
    appDataRequest<any[]>(
      `usage_counters?user_uid=eq.${dbValue(userUid)}&select=period_start,period_end,analyses,ai_messages,recommendation_refreshes&order=period_start.desc&limit=1`
    ),
    appDataRequest<any[]>(
      `app_users?firebase_uid=eq.${dbValue(userUid)}&select=firebase_uid,email,display_name,photo_url,created_at,updated_at,last_seen_at&limit=1`
    ),
    route
      ? appDataRequest<any[]>(
          `visit_route_stops?route_id=eq.${dbValue(route.id)}&select=business_id,position,visit_status,business_snapshot,added_at&order=position.asc`
        )
      : Promise.resolve([]),
    getCreditStatus(userUid),
  ]);

  const leads: Record<string, any> = {};
  for (const row of leadRows) {
    // Shared pipelines come ordered by recency: the most recent row for a business wins.
    if (leads[row.business_id]) continue;
    leads[row.business_id] = {
      status: row.status,
      notes: row.notes || '',
      updatedAt: row.updated_at,
      business: row.business_snapshot || null,
      by: team?.pipelineMode === 'shared' ? row.user_uid : undefined,
    };
  }

  const favorites: Record<string, boolean> = {};
  for (const row of favoriteRows) favorites[row.business_id] = true;

  const favoriteTimes: Record<string, string> = {};
  for (const row of favoriteRows) if (row.created_at) favoriteTimes[row.business_id] = row.created_at;

  const favoriteBusinesses = favoriteRows
    .map((row) => row.business_snapshot)
    .filter((business) => business && typeof business.id === 'string');

  const persistedSubscription = subscriptionRows[0] || {};

  return {
    user: profileRows[0] || null,
    workspaceId,
    team: team ? { role: team.role, pipelineMode: team.pipelineMode, workspaceName: team.workspaceName, isTeam: team.role !== 'owner' || team.pipelineMode === 'shared' } : null,
    leads,
    favorites,
    favoriteBusinesses,
    favoriteTimes,
    settings: settingsRows[0] || { auto_enrich: true, results_batch_size: 30 },
    recommendationEvents: eventRows.filter((event) =>
      !String(event?.query || '').startsWith('__scoutly_credit_') &&
      !String(event?.query || '').startsWith('__scoutly_campaign_')
    ),
    recentBusinesses: recentRows,
    subscription: {
      ...persistedSubscription,
      plan: subscriptionAccess.plan,
      status: subscriptionAccess.status,
      current_period_start: subscriptionAccess.current_period_start,
      current_period_end: subscriptionAccess.current_period_end,
    },
    usage: usageRows[0] || null,
    access,
    route: {
      exists: Boolean(route),
      stops: routeStops.map((row) => ({
        business: row.business_snapshot,
        visitStatus: row.visit_status,
        addedAt: new Date(row.added_at).getTime(),
      })),
    },
  };
}

type PaidPlan = 'go' | 'pro' | 'agency';
const SHAREABLE_PROMOTION_CODE = 'scoutlypro10';
const PRO_EMAIL_CAMPAIGN_ID = 'pro_email_dec7_999';
const PRO_EMAIL_CAMPAIGN_COOKIE = 'scoutly_pro_email_offer';
const PRO_EMAIL_CAMPAIGN_COOKIE_TTL_SECONDS = 7 * 24 * 60 * 60;
const PRO_EMAIL_CAMPAIGN_COUPON_ID = 'scoutly_pro_email_999_dec2026_v1';
const PRO_EMAIL_CAMPAIGN_CLICK_QUERY = '__scoutly_campaign_pro_email_click_v1__';
const PRO_EMAIL_CAMPAIGN_CHECKOUT_QUERY = '__scoutly_campaign_pro_email_checkout_v1__';
const PRO_EMAIL_CAMPAIGN_PAID_QUERY = '__scoutly_campaign_pro_email_paid_v1__';

type ProEmailCampaignCookie = { uid: string; email: string; campaign: string; exp: number };

function signProEmailCampaignCookie(payload: ProEmailCampaignCookie) {
  const secret = String(process.env.STRIPE_SECRET_KEY || '').trim();
  if (!secret) throw Object.assign(new Error('Oferta indisponível.'), { statusCode: 503 });
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return encoded + '.' + signature;
}

function readProEmailCampaignCookie(req: VercelRequest): ProEmailCampaignCookie | null {
  const secret = String(process.env.STRIPE_SECRET_KEY || '').trim();
  if (!secret) return null;
  const cookieHeader = String(req.headers.cookie || '');
  const part = cookieHeader.split(';').map((value) => value.trim()).find((value) => value.startsWith(PRO_EMAIL_CAMPAIGN_COOKIE + '='));
  if (!part) return null;
  const raw = part.slice(PRO_EMAIL_CAMPAIGN_COOKIE.length + 1);
  const [encoded, signature] = raw.split('.');
  if (!encoded || !signature) return null;
  const expected = createHmac('sha256', secret).update(encoded).digest('base64url');
  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (receivedBuffer.length !== expectedBuffer.length || !timingSafeEqual(receivedBuffer, expectedBuffer)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as ProEmailCampaignCookie;
    if (
      payload.campaign !== PRO_EMAIL_CAMPAIGN_ID ||
      !payload.uid ||
      !payload.email ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= Date.now()
    ) return null;
    return payload;
  } catch {
    return null;
  }
}

function hasValidProEmailCampaignCookie(req: VercelRequest, identity: { uid: string; email: string | null }) {
  const payload = readProEmailCampaignCookie(req);
  return Boolean(payload && identity.email &&
    payload.uid === identity.uid &&
    payload.email.toLowerCase() === identity.email.trim().toLowerCase());
}

function emailFromCampaignRequest(req: VercelRequest) {
  const rawUrl = String(req.url || '');
  const match = rawUrl.match(/[?&]email=([^&]+)/i);
  const rawEmail = match?.[1] || String(req.query?.email || '');
  try {
    return decodeURIComponent(rawEmail.replace(/\+/g, '%2B')).trim().toLowerCase();
  } catch {
    return '';
  }
}

async function recordProEmailCampaignEvent(
  userUid: string,
  workspaceId: string,
  event: 'click' | 'checkout' | 'paid',
  metadata: Record<string, unknown> = {},
) {
  const query = event === 'click'
    ? PRO_EMAIL_CAMPAIGN_CLICK_QUERY
    : event === 'checkout'
      ? PRO_EMAIL_CAMPAIGN_CHECKOUT_QUERY
      : PRO_EMAIL_CAMPAIGN_PAID_QUERY;
  const existing = await appDataRequest<Array<{ id: string }>>(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}&event_type=eq.search&query=eq.${dbValue(query)}&select=id&limit=1`
  );
  if (existing.length) return false;
  await appDataRequest('recommendation_events', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      user_uid: userUid,
      workspace_id: workspaceId,
      event_type: 'search',
      business_id: '__scoutly_pro_email_campaign__',
      query,
      metadata: { kind: 'pro_email_campaign', event, campaign: PRO_EMAIL_CAMPAIGN_ID, ...metadata },
    }),
  });
  return true;
}

async function handleProEmailCampaignMagicLink(req: VercelRequest, res: VercelResponse) {
  const email = emailFromCampaignRequest(req);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).send('Link de oferta inválido. Abra novamente o e-mail do Scoutly.');
  }
  try {
    const users = await appDataRequest<Array<{ firebase_uid: string; email: string | null }>>(
      `app_users?email=ilike.${dbValue(email)}&select=firebase_uid,email&limit=2`
    );
    const user = users[0];
    if (!user?.firebase_uid || !user.email || users.length !== 1) {
      return res.redirect(302, '/login?campaign_offer=account_not_found');
    }
    const [workspaces, subscriptions] = await Promise.all([
      appDataRequest<Array<{ id: string }>>(
        `workspaces?owner_uid=eq.${dbValue(user.firebase_uid)}&select=id&limit=1`
      ),
      appDataRequest<any[]>(
        `subscriptions?user_uid=eq.${dbValue(user.firebase_uid)}&select=provider,provider_subscription_id,plan,status&limit=1`
      ),
    ]);
    const subscription = subscriptions[0] || null;
    if (
      subscription?.provider_subscription_id &&
      String(subscription.provider || '').toLowerCase() === 'stripe' &&
      ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'].includes(String(subscription.status || '').toLowerCase())
    ) {
      return res.redirect(302, '/dashboard?campaign_offer=already_subscribed');
    }
    const workspaceId = workspaces[0]?.id;
    if (!workspaceId) return res.redirect(302, '/login?campaign_offer=account_not_found');

    await recordProEmailCampaignEvent(user.firebase_uid, workspaceId, 'click', { channel: 'email' });
    const payload: ProEmailCampaignCookie = {
      uid: user.firebase_uid,
      email: user.email.trim().toLowerCase(),
      campaign: PRO_EMAIL_CAMPAIGN_ID,
      exp: Date.now() + PRO_EMAIL_CAMPAIGN_COOKIE_TTL_SECONDS * 1000,
    };
    const token = signProEmailCampaignCookie(payload);
    res.setHeader('Set-Cookie',
      `${PRO_EMAIL_CAMPAIGN_COOKIE}=${token}; Path=/; Max-Age=${PRO_EMAIL_CAMPAIGN_COOKIE_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`
    );
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    return res.redirect(302, '/dashboard?campaign_offer=' + PRO_EMAIL_CAMPAIGN_ID);
  } catch (error: any) {
    console.error('[Pro email campaign click]:', error?.message || error);
    return res.redirect(302, '/dashboard?campaign_offer=temporarily_unavailable');
  }
}

async function createProEmailCampaignCheckout(
  req: VercelRequest,
  identity: { uid: string; email: string | null },
  workspaceId: string,
) {
  const campaignCookie = readProEmailCampaignCookie(req);
  if (!campaignCookie || !identity.email ||
      campaignCookie.uid !== identity.uid ||
      campaignCookie.email.toLowerCase() !== identity.email.trim().toLowerCase()) {
    throw Object.assign(new Error('Abra o link da oferta enviado para o e-mail desta conta para ativar o desconto.'), {
      statusCode: 403, code: 'PRO_EMAIL_PROMO_LINK_REQUIRED',
    });
  }

  const stripeSecret = String(process.env.STRIPE_SECRET_KEY || '').trim();
  const priceId = String(process.env.STRIPE_PRICE_PRO || '').trim();
  if (!stripeSecret || !priceId.startsWith('price_')) {
    throw Object.assign(new Error('A oferta do Scoutly Pro está temporariamente indisponível.'), { statusCode: 503 });
  }

  const existingRows = await appDataRequest<any[]>(
    `subscriptions?user_uid=eq.${dbValue(identity.uid)}&select=provider_customer_id,provider_subscription_id,plan,status&limit=1`
  );
  const existing = existingRows[0] || null;
  if (
    existing?.provider_subscription_id &&
    ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'].includes(String(existing.status || '')) &&
    ['go', 'pro', 'agency'].includes(String(existing.plan || ''))
  ) {
    throw Object.assign(new Error('Sua conta já possui uma assinatura Stripe existente.'), { statusCode: 409 });
  }

  const priorCheckouts = await appDataRequest<Array<{ metadata?: Record<string, any> }>>(
    `recommendation_events?user_uid=eq.${dbValue(identity.uid)}&event_type=eq.search&query=eq.${dbValue(PRO_EMAIL_CAMPAIGN_CHECKOUT_QUERY)}&select=metadata&limit=1`
  );
  const priorSessionId = String(priorCheckouts[0]?.metadata?.checkout_session_id || '');
  if (priorSessionId.startsWith('cs_')) {
    const priorResponse = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(priorSessionId)}`, {
      headers: { Authorization: `Bearer ${stripeSecret}` },
      signal: AbortSignal.timeout(12000),
    });
    const priorSession = await priorResponse.json().catch(() => ({}));
    if (priorResponse.ok && priorSession?.status === 'open' && priorSession?.url) {
      return { id: priorSession.id as string, url: priorSession.url as string, offerPriceCents: 999, bonusCredits: 20 };
    }
    if (priorResponse.ok && priorSession?.payment_status === 'paid') {
      throw Object.assign(new Error('Esta oferta já foi utilizada nesta conta.'), { statusCode: 409 });
    }
  }

  const priceResponse = await fetch(`https://api.stripe.com/v1/prices/${encodeURIComponent(priceId)}`, {
    headers: { Authorization: `Bearer ${stripeSecret}` },
    signal: AbortSignal.timeout(12000),
  });
  const price = await priceResponse.json().catch(() => ({}));
  const normalAmount = Number(price?.unit_amount);
  if (
    !priceResponse.ok || price?.active === false ||
    String(price?.currency || '').toLowerCase() !== 'brl' ||
    price?.recurring?.interval !== 'month' ||
    !Number.isInteger(normalAmount) || normalAmount <= 999
  ) {
    throw Object.assign(new Error('O preço mensal do Scoutly Pro não permite aplicar esta oferta.'), { statusCode: 409 });
  }

  const amountOff = normalAmount - 999;
  const couponUrl = `https://api.stripe.com/v1/coupons/${encodeURIComponent(PRO_EMAIL_CAMPAIGN_COUPON_ID)}`;
  let couponResponse = await fetch(couponUrl, {
    headers: { Authorization: `Bearer ${stripeSecret}` },
    signal: AbortSignal.timeout(12000),
  });
  let coupon = couponResponse.status === 404 ? null : await couponResponse.json().catch(() => ({}));
  if (!couponResponse.ok && couponResponse.status !== 404) {
    throw Object.assign(new Error(coupon?.error?.message || 'Não foi possível validar a promoção na Stripe.'), { statusCode: 502 });
  }
  if (coupon?.id && (
    coupon.valid === false ||
    Number(coupon.amount_off) !== amountOff ||
    String(coupon.currency || '').toLowerCase() !== 'brl' ||
    coupon.duration !== 'once'
  )) {
    throw Object.assign(new Error('A configuração do desconto Pro precisa ser revisada na Stripe.'), { statusCode: 409 });
  }
  if (!coupon?.id) {
    const couponParams = new URLSearchParams();
    couponParams.set('id', PRO_EMAIL_CAMPAIGN_COUPON_ID);
    couponParams.set('duration', 'once');
    couponParams.set('amount_off', String(amountOff));
    couponParams.set('currency', 'brl');
    couponParams.set('max_redemptions', '64');
    couponParams.set('name', 'Scoutly Pro — primeiro mês R$ 9,99 + 20 créditos');
    couponParams.set('metadata[scoutly_campaign]', PRO_EMAIL_CAMPAIGN_ID);
    couponParams.set('metadata[target_first_month_cents]', '999');
    couponParams.set('metadata[bonus_business_credits]', '20');
    couponResponse = await fetch('https://api.stripe.com/v1/coupons', {
      method: 'POST',
      headers: { Authorization: `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: couponParams.toString(),
      signal: AbortSignal.timeout(12000),
    });
    coupon = await couponResponse.json().catch(() => ({}));
    if (!couponResponse.ok || !coupon?.id) {
      throw Object.assign(new Error(coupon?.error?.message || 'Não foi possível preparar o desconto Pro.'), { statusCode: 502 });
    }
  }

  const origin = getRequestOrigin(req);
  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  params.set('discounts[0][coupon]', String(coupon.id));
  params.set('success_url', `${origin}/dashboard?billing=success&pro_email_offer=1&session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${origin}/dashboard?billing=cancel&pro_email_offer=1`);
  params.set('client_reference_id', identity.uid);
  params.set('metadata[firebase_uid]', identity.uid);
  params.set('metadata[plan]', 'pro');
  params.set('metadata[scoutly_campaign]', PRO_EMAIL_CAMPAIGN_ID);
  params.set('metadata[scoutly_bonus_credits]', '20');
  params.set('subscription_data[metadata][firebase_uid]', identity.uid);
  params.set('subscription_data[metadata][plan]', 'pro');
  params.set('subscription_data[metadata][scoutly_campaign]', PRO_EMAIL_CAMPAIGN_ID);
  params.set('subscription_data[metadata][scoutly_bonus_credits]', '20');
  if (existing?.provider_customer_id) params.set('customer', String(existing.provider_customer_id));
  else if (identity.email) params.set('customer_email', identity.email);

  const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.url) {
    throw Object.assign(new Error(data?.error?.message || `Stripe HTTP ${response.status}`), { statusCode: 502 });
  }
  await recordProEmailCampaignEvent(identity.uid, workspaceId, 'checkout', {
    checkout_session_id: String(data.id || ''),
    plan: 'pro',
    offer_price_cents: 999,
    bonus_credits: 20,
  });
  return { id: data.id as string, url: data.url as string, offerPriceCents: 999, bonusCredits: 20 };
}

function getRequestOrigin(req: VercelRequest) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
  const forwardedProto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  if (host) return `${forwardedProto}://${host}`;
  return String(process.env.APP_URL || 'https://www.scoutly.pro').replace(/\/$/, '');
}

function getRequestedPromotionCode(req: VercelRequest) {
  const explicitCode = String(req.body?.promotionCode || '').trim().toLowerCase();
  if (explicitCode === SHAREABLE_PROMOTION_CODE) return explicitCode;

  const cookieHeader = String(req.headers.cookie || '');
  for (const part of cookieHeader.split(';')) {
    const [rawKey, ...rawValueParts] = part.trim().split('=');
    if (rawKey !== 'scoutly_promo_code') continue;
    const cookieCode = decodeURIComponent(rawValueParts.join('=') || '').trim().toLowerCase();
    if (cookieCode === SHAREABLE_PROMOTION_CODE) return cookieCode;
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      const refererCode = String(new URL(referer).searchParams.get('promo') || '').trim().toLowerCase();
      if (refererCode === SHAREABLE_PROMOTION_CODE) return refererCode;
    } catch {
      // Ignore malformed referrer URLs.
    }
  }
  return null;
}

async function resolveStripePromotionCode(stripeSecret: string, code: string) {
  const params = new URLSearchParams({ active: 'true', code, limit: '1' });
  const response = await fetch(`https://api.stripe.com/v1/promotion_codes?${params.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${stripeSecret}` },
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(data?.error?.message || `Stripe HTTP ${response.status}`), { statusCode: 502 });
  }
  const promotionCodeId = String(data?.data?.[0]?.id || '').trim();
  return promotionCodeId.startsWith('promo_') ? promotionCodeId : null;
}

async function createStripeCheckout(
  req: VercelRequest,
  identity: { uid: string; email: string | null },
  plan: PaidPlan
) {
  const stripeSecret = String(process.env.STRIPE_SECRET_KEY || '');
  if (!stripeSecret) throw Object.assign(new Error('STRIPE_SECRET_KEY não configurada'), { statusCode: 503 });

  const requestedPromotionCode = getRequestedPromotionCode(req);
  const promotionCodeId = requestedPromotionCode
    ? await resolveStripePromotionCode(stripeSecret, requestedPromotionCode)
    : null;
  if (requestedPromotionCode && !promotionCodeId) {
    throw Object.assign(new Error('O cupom scoutlypro10 não está ativo ou não foi encontrado na Stripe.'), { statusCode: 409 });
  }

  const priceByPlan: Record<PaidPlan, string> = {
    go: String(process.env.STRIPE_PRICE_GO || ''),
    pro: String(process.env.STRIPE_PRICE_PRO || ''),
    agency: String(process.env.STRIPE_PRICE_AGENCY || ''),
  };
  const priceId = priceByPlan[plan];
  if (!priceId || !priceId.startsWith('price_')) {
    throw Object.assign(new Error(`Preço Stripe do plano ${plan} não configurado`), { statusCode: 503 });
  }

  const referralRows = await appDataRequest<any[]>(
    `referral_attributions?referred_user_uid=eq.${dbValue(identity.uid)}&status=eq.pending&select=id&limit=1`
  );
  const hasReferral = referralRows.length > 0;
  const existingRows = await appDataRequest<any[]>(
    `subscriptions?user_uid=eq.${dbValue(identity.uid)}&select=provider_customer_id,provider_subscription_id,plan,status&limit=1`
  );
  const existing = existingRows[0] || null;
  if (
    existing?.provider_subscription_id &&
    ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'].includes(String(existing.status || '')) &&
    ['go', 'pro', 'agency'].includes(String(existing.plan || ''))
  ) {
    throw Object.assign(new Error('Sua conta já possui uma assinatura Stripe existente. Gerencie-a pelo portal de cobrança.'), { statusCode: 409 });
  }

  const origin = getRequestOrigin(req);
  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  params.set('success_url', `${origin}/dashboard?billing=success&session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${origin}/dashboard?billing=cancel`);
  params.set('client_reference_id', identity.uid);
  params.set('metadata[firebase_uid]', identity.uid);
  params.set('metadata[plan]', plan);
  params.set('subscription_data[metadata][firebase_uid]', identity.uid);
  params.set('subscription_data[metadata][plan]', plan);

  if (hasReferral) {
    const couponId = 'scoutly_referral_20_first_month_v1';
    const couponUrl = `https://api.stripe.com/v1/coupons/${couponId}`;
    let couponResponse = await fetch(couponUrl, { headers: { Authorization: `Bearer ${stripeSecret}` }, signal: AbortSignal.timeout(12000) });
    if (couponResponse.status === 404) {
      const couponParams = new URLSearchParams({ id: couponId, percent_off: '20', duration: 'once', name: 'Scoutly Referral · 20% no primeiro mês' });
      couponResponse = await fetch('https://api.stripe.com/v1/coupons', { method: 'POST', headers: { Authorization: `Bearer ${stripeSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: couponParams.toString(), signal: AbortSignal.timeout(12000) });
    }
    const coupon = await couponResponse.json().catch(() => ({}));
    if (!couponResponse.ok || !coupon?.id || Number(coupon?.percent_off) !== 20 || coupon?.duration !== 'once') throw Object.assign(new Error(coupon?.error?.message || 'O cupom de indicação da Stripe está ausente ou configurado incorretamente.'), { statusCode: 502 });
    params.set('discounts[0][coupon]', couponId);
    params.set('metadata[scoutly_referral]', 'true');
    params.set('subscription_data[metadata][scoutly_referral]', 'true');
  } else if (promotionCodeId) params.set('discounts[0][promotion_code]', promotionCodeId);
  else params.set('allow_promotion_codes', 'true');

  if (existing?.provider_customer_id) params.set('customer', String(existing.provider_customer_id));
  else if (identity.email) params.set('customer_email', identity.email);

  const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${stripeSecret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.url) {
    throw Object.assign(new Error(data?.error?.message || `Stripe HTTP ${response.status}`), { statusCode: 502 });
  }
  return { id: data.id as string, url: data.url as string };
}


const GO_BLACK_FRIDAY_ENDS_AT = Date.parse('2026-12-01T02:59:59.999Z');
const GO_BLACK_FRIDAY_COUPON_ID = 'scoutly_go_black_friday_990_202611_v1';
const GO_BLACK_FRIDAY_BONUS_QUERY = '__scoutly_go_black_friday_bonus_grant_v1__';

async function createGoBlackFridayCheckout(
  req: VercelRequest,
  identity: { uid: string; email: string | null }
) {
  if (Date.now() >= GO_BLACK_FRIDAY_ENDS_AT) {
    throw Object.assign(new Error('A oferta do Scoutly Go por R$ 9,90 terminou em 30/11/2026.'), {
      statusCode: 409, code: 'GO_PROMO_UNAVAILABLE',
    });
  }

  const stripeSecret = String(process.env.STRIPE_SECRET_KEY || '').trim();
  const priceId = String(process.env.STRIPE_PRICE_GO || '').trim();
  if (!stripeSecret || !priceId.startsWith('price_')) {
    throw Object.assign(new Error('A oferta do Scoutly Go está temporariamente indisponível.'), { statusCode: 503 });
  }

  const existingBonus = await appDataRequest<any[]>(
    `recommendation_events?user_uid=eq.${dbValue(identity.uid)}&event_type=eq.search&query=eq.${dbValue(GO_BLACK_FRIDAY_BONUS_QUERY)}&select=id&limit=1`
  );
  if (existingBonus.length) {
    throw Object.assign(new Error('Esta oferta já foi resgatada nesta conta.'), {
      statusCode: 409, code: 'GO_PROMO_ALREADY_REDEEMED',
    });
  }

  const existingRows = await appDataRequest<any[]>(
    `subscriptions?user_uid=eq.${dbValue(identity.uid)}&select=provider_customer_id,provider_subscription_id,plan,status&limit=1`
  );
  const existing = existingRows[0] || null;
  if (
    existing?.provider_subscription_id &&
    ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'].includes(String(existing.status || '')) &&
    ['go', 'pro', 'agency'].includes(String(existing.plan || ''))
  ) {
    throw Object.assign(new Error('Sua conta já possui uma assinatura Stripe existente. Gerencie-a pelo portal de cobrança.'), { statusCode: 409 });
  }

  const priceResponse = await fetch(`https://api.stripe.com/v1/prices/${encodeURIComponent(priceId)}`, {
    headers: { Authorization: `Bearer ${stripeSecret}` },
    signal: AbortSignal.timeout(12000),
  });
  const price = await priceResponse.json().catch(() => ({}));
  const normalAmount = Number(price?.unit_amount);
  if (
    !priceResponse.ok ||
    price?.active === false ||
    String(price?.currency || '').toLowerCase() !== 'brl' ||
    price?.recurring?.interval !== 'month' ||
    !Number.isInteger(normalAmount) ||
    normalAmount <= 990
  ) {
    throw Object.assign(new Error('O preço mensal do Scoutly Go não permite aplicar esta oferta.'), {
      statusCode: 409, code: 'GO_PROMO_PRICE_INVALID',
    });
  }

  const amountOff = normalAmount - 990;
  const couponUrl = `https://api.stripe.com/v1/coupons/${encodeURIComponent(GO_BLACK_FRIDAY_COUPON_ID)}`;
  let couponResponse = await fetch(couponUrl, {
    headers: { Authorization: `Bearer ${stripeSecret}` },
    signal: AbortSignal.timeout(12000),
  });
  let coupon = couponResponse.status === 404 ? null : await couponResponse.json().catch(() => ({}));

  if (!couponResponse.ok && couponResponse.status !== 404) {
    throw Object.assign(new Error(coupon?.error?.message || 'Não foi possível validar a promoção na Stripe.'), { statusCode: 502 });
  }

  if (coupon?.id && (
    coupon.valid === false ||
    Number(coupon.amount_off) !== amountOff ||
    String(coupon.currency || '').toLowerCase() !== 'brl' ||
    coupon.duration !== 'once'
  )) {
    throw Object.assign(new Error('A configuração do desconto do Scoutly Go precisa ser revisada na Stripe.'), { statusCode: 409 });
  }

  if (!coupon?.id) {
    const couponParams = new URLSearchParams();
    couponParams.set('id', GO_BLACK_FRIDAY_COUPON_ID);
    couponParams.set('duration', 'once');
    couponParams.set('amount_off', String(amountOff));
    couponParams.set('currency', 'brl');
    couponParams.set('redeem_by', String(Math.floor(GO_BLACK_FRIDAY_ENDS_AT / 1000)));
    couponParams.set('name', 'Scoutly Black Friday — Go R$ 9,90 + 15 créditos');
    couponParams.set('metadata[scoutly_campaign]', 'black_friday_go_990_2026');
    couponParams.set('metadata[target_first_month_cents]', '990');
    couponParams.set('metadata[bonus_business_credits]', '15');
    couponResponse = await fetch('https://api.stripe.com/v1/coupons', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeSecret}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: couponParams.toString(),
      signal: AbortSignal.timeout(12000),
    });
    coupon = await couponResponse.json().catch(() => ({}));
    if (!couponResponse.ok || !coupon?.id) {
      throw Object.assign(new Error(coupon?.error?.message || 'Não foi possível preparar o desconto do Scoutly Go.'), { statusCode: 502 });
    }
  }

  const origin = getRequestOrigin(req);
  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  params.set('discounts[0][coupon]', String(coupon.id));
  params.set('success_url', `${origin}/dashboard?billing=success&go_offer=1&session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${origin}/dashboard?billing=cancel&go_offer=1`);
  params.set('client_reference_id', identity.uid);
  params.set('metadata[firebase_uid]', identity.uid);
  params.set('metadata[plan]', 'go');
  params.set('metadata[scoutly_go_promo]', 'black_friday_go_990_2026');
  params.set('metadata[go_bonus_credits]', '15');
  params.set('subscription_data[metadata][firebase_uid]', identity.uid);
  params.set('subscription_data[metadata][plan]', 'go');
  params.set('subscription_data[metadata][scoutly_go_promo]', 'black_friday_go_990_2026');
  params.set('subscription_data[metadata][go_bonus_credits]', '15');

  if (existing?.provider_customer_id) params.set('customer', String(existing.provider_customer_id));
  else if (identity.email) params.set('customer_email', identity.email);

  const remainingMs = GO_BLACK_FRIDAY_ENDS_AT - Date.now();
  if (remainingMs >= 30 * 60 * 1000) {
    params.set('expires_at', String(Math.floor(GO_BLACK_FRIDAY_ENDS_AT / 1000)));
  }

  const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${stripeSecret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.url) {
    throw Object.assign(new Error(data?.error?.message || `Stripe HTTP ${response.status}`), { statusCode: 502 });
  }
  return {
    id: data.id as string,
    url: data.url as string,
    offerPriceCents: 990,
    bonusCredits: 15,
    expiresAt: new Date(GO_BLACK_FRIDAY_ENDS_AT).toISOString(),
  };
}

function publicError(error: any, statusCode: number) {
  const safeCodes = new Set([
    'DAILY_CREDIT_LIMIT',
    'MONTHLY_CREDIT_LIMIT',
    'GO_PROMO_UNAVAILABLE',
    'GO_PROMO_ALREADY_REDEEMED',
    'GO_PROMO_PRICE_INVALID',
    'PRO_EMAIL_PROMO_LINK_REQUIRED',
    'CONTACTS_REQUIRE_PAID_PLAN',
    'AI_REQUIRES_PAID_PLAN',
    'RECOMMENDATIONS_REQUIRE_PAID_PLAN',
    'INVALID_BUSINESS_TOKEN',
    'CREDIT_RESERVATION_FAILED',
    'PROFILE_MIGRATION_PENDING',
    'DEMO_MIGRATION_PENDING',
    'FLIGHT_LIMIT_REACHED',
    'TEAM_MIGRATION_PENDING',
    'TEAM_NOT_FOUND',
    'TEAM_FORBIDDEN',
    'TEAM_BILLING_MANAGED',
    'TEAM_REQUIRES_AGENCY',
    'TEAM_INVALID',
    'TEAM_INVALID_EMAIL',
    'TEAM_ALREADY_MEMBER',
    'TEAM_ALREADY_INVITED',
    'TEAM_SEATS_FULL',
    'TEAM_SEATS_IN_USE',
    'TEAM_SEAT_BILLING_PENDING',
    'TEAM_INVITE_INVALID',
    'TEAM_INVITE_EXPIRED',
    'TEAM_INVITE_EMAIL_MISMATCH',
    'FLIGHT_MIGRATION_PENDING',
    'DEMO_LIMIT_REACHED',
    'DEMO_NOT_FOUND',
    'DEMO_INVALID',
    'LLM_UNAVAILABLE',
    'ALERT_NO_QUERY',
    'ALERT_NO_AREA',
    'ALERT_DUPLICATE',
    'ALERT_LIMIT',
    'ALERTS_MIGRATION_PENDING',
    'NOTIFICATIONS_MIGRATION_PENDING',
  ]);
  const code = String(error?.code || '');
  if (safeCodes.has(code)) {
    const detail = Array.isArray(error?.failures) && error.failures.length ? error.failures.slice(0, 6).join(' | ') : undefined;
    return { error: error?.message || 'Não foi possível concluir esta ação.', code, detail };
  }
  if (statusCode === 401) return { error: 'Sua sessão expirou. Entre novamente.' };
  if (statusCode >= 500) return { error: 'Não foi possível concluir esta ação agora. Tente novamente em instantes.' };
  return { error: 'Não foi possível concluir esta ação.', code: code || undefined };
}

async function servePublicDemo(req: VercelRequest, res: VercelResponse) {
  const slug = String(req.query?.slug || '').toLowerCase();
  const html = await renderPublicDemoSite(slug, { countView: String(req.query?.preview || '') !== '1' });
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Content-Security-Policy', DEMO_CSP);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!html) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(404).send(renderDemoNotFound());
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Views are counted per request, so keep the edge cache short.
  res.setHeader('Cache-Control', 'public, s-maxage=10, stale-while-revalidate=60');
  return res.status(200).send(html);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Keep Identity Pass inside this existing route to stay within the Hobby plan's
  // 12-function deployment limit. These actions are handled before the regular
  // Firebase-session requirement because passkey sign-in starts anonymously.
  const identityPassAction = String(req.body?.action || '');
  if (req.method === 'POST' && [
    'authentication-options',
    'authenticate',
    'list',
    'registration-options',
    'registration-verify',
    'remove',
  ].includes(identityPassAction)) {
    return identityPassHandler(req as any, res as any);
  }
  // Daily cron (see vercel.json): authenticated by CRON_SECRET, which Vercel sends as a bearer token.
  if (String(req.query?.__scoutly_handler || '') === 'alerts-cron') {
    const secret = String(process.env.CRON_SECRET || '').trim();
    if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Unauthorized' });
    try {
      return res.status(200).json(await runAlertsCron());
    } catch (error: any) {
      console.error('[API /api/leads alerts-cron]:', error?.message || error);
      return res.status(500).json({ error: error?.message || 'Falha ao verificar alertas.' });
    }
  }

  if (req.method === 'GET' && String(req.query?.view || '') === 'pro-email-campaign') {
    return handleProEmailCampaignMagicLink(req, res);
  }

  if (req.method === 'GET' && String(req.query?.view || '') === 'demo') {
    try {
      return await servePublicDemo(req, res);
    } catch (error: any) {
      console.error('[API /api/leads demo]:', error?.message || error);
      return res.status(500).send('Erro ao carregar a página.');
    }
  }

  try {
    const identity = await requireFirebaseIdentity(req as any);
    const { workspaceId } = await ensureAppUser(identity);

    if (req.method === 'GET') {
      if (String(req.query?.view || '') === 'access') {
        const [access, subscription] = await Promise.all([
          getCreditStatus(identity.uid),
          getSubscriptionAccess(identity.uid),
        ]);
        return res.status(200).json({ access, subscription });
      }
      return res.status(200).json(await bootstrap(identity.uid, workspaceId));
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', ['GET', 'POST']);
      return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
    }

    const action = String(req.body?.action || '');

    if (action === 'sync-user') {
      const referralCode = String(req.body?.referralCode || '').trim();
      let referralResult: any = null;
      if (referralCode) {
        try { referralResult = await attachReferral(identity.uid, referralCode); }
        catch (error: any) { console.warn('[Referral attribution]', error?.message || error); }
      }
      return res.status(200).json({ success: true, user: identity, workspaceId, referralResult });
    }

    if (action === 'access-status') {
      return res.status(200).json({ access: await getCreditStatus(identity.uid) });
    }

    if (action === 'unlock-business') {
      const businessId = String(req.body?.businessId || '').trim();
      const token = String(req.body?.sealedContactToken || '').trim();
      if (!businessId || !token) return res.status(400).json({ error: 'Dados protegidos do negócio são obrigatórios.' });

      await assertFeatureEnabled(identity.uid, 'email_unlock');
      const contacts = unsealBusinessContacts(token, businessId);
      const alreadyUnlocked = await hasBusinessUnlockAccess(identity.uid, businessId);
      // Reopening the same business must not charge another credit.
      const access = alreadyUnlocked
        ? await getCreditStatus(identity.uid)
        : await consumeBusinessCredit(identity.uid, workspaceId, businessId);
      return res.status(200).json({
        success: true,
        business: {
          id: businessId,
          phone: contacts.phone,
          phones: contacts.phones,
          email: contacts.email,
          emails: contacts.emails,
          emailLocked: false,
          hasProtectedEmail: Boolean(contacts.email || contacts.emails?.length),
          contactLocked: false,
          sealedContactToken: null,
        },
        access,
      });
    }

    if (action === 'create-checkout' || action === 'create-billing-portal') await assertCanManageBilling(identity.uid);
    if (action === 'create-go-promo-checkout') await assertCanManageBilling(identity.uid);

    if (action === 'create-go-promo-checkout') {
      return res.status(200).json(await createGoBlackFridayCheckout(req, identity));
    }

    if (action === 'billing-event') {
      const eventName = String(req.body?.eventName || '');
      if (!['plans_view', 'checkout_cancelled'].includes(eventName)) {
        return res.status(400).json({ error: 'Evento de cobrança inválido' });
      }
      const requestedPlan = String(req.body?.plan || '').toLowerCase();
      await recordBillingEvent(
        identity.uid,
        workspaceId,
        eventName as 'plans_view' | 'checkout_cancelled',
        requestedPlan,
      );
      return res.status(201).json({ success: true });
    }

    if (action === 'create-checkout') {
      const plan = String(req.body?.plan || '').toLowerCase();
      if (!['go', 'pro', 'agency'].includes(plan)) return res.status(400).json({ error: 'Plano inválido' });
      const referralRows = await appDataRequest<any[]>(
        `referral_attributions?referred_user_uid=eq.${dbValue(identity.uid)}&status=eq.pending&select=id&limit=1`
      );
      const usesEmailOffer = plan === 'pro' && !referralRows.length && hasValidProEmailCampaignCookie(req, identity);
      const checkout = usesEmailOffer
        ? await createProEmailCampaignCheckout(req, identity, workspaceId)
        : await createStripeCheckout(req, identity, plan as PaidPlan);
      await recordBillingEvent(identity.uid, workspaceId, 'checkout_started', plan);
      return res.status(200).json(checkout);
    }

    if (action === 'confirm-checkout') {
      const sessionId = String(req.body?.sessionId || '').trim();
      if (!sessionId.startsWith('cs_')) return res.status(400).json({ error: 'Sessão de checkout inválida' });
      const confirmed = await confirmStripeCheckoutSession(sessionId, identity.uid);
      if (
        String(confirmed.session?.metadata?.scoutly_campaign || '') === PRO_EMAIL_CAMPAIGN_ID &&
        String(confirmed.session?.metadata?.plan || '') === 'pro' &&
        ['paid', 'no_payment_required'].includes(String(confirmed.session?.payment_status || ''))
      ) {
        await grantProEmailCampaignBonusCredits(identity.uid, sessionId);
        await recordProEmailCampaignEvent(identity.uid, workspaceId, 'paid', {
          checkout_session_id: sessionId,
          bonus_credits: 20,
        });
      }
      await recordBillingEvent(
        identity.uid,
        workspaceId,
        'checkout_completed',
        confirmed.subscription?.plan,
      );
      return res.status(200).json({ success: true, subscription: confirmed.subscription });
    }

    if (action === 'create-billing-portal') {
      const origin = getRequestOrigin(req);
      const targetPlan = String(req.body?.plan || '').toLowerCase();
      const portal = await createStripeBillingPortal(
        identity.uid,
        `${origin}/dashboard?billing=portal-return`,
        ['go', 'pro', 'agency'].includes(targetPlan) ? (targetPlan as PaidPlan) : null
      );
      return res.status(200).json(portal);
    }

    if (action === 'refresh-subscription') {
      const subscription = await refreshStripeSubscriptionForUser(identity.uid);
      return res.status(200).json({ success: true, subscription });
    }

    if (action === 'update-profile') {
      const displayName = String(req.body?.displayName || '').trim().slice(0, 120);
      if (!displayName) return res.status(400).json({ error: 'Nome inválido' });
      await appDataRequest(`app_users?firebase_uid=eq.${dbValue(identity.uid)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ display_name: displayName }),
      });
      return res.status(200).json({ success: true });
    }

    if (action === 'save-lead') {
      const businessId = String(req.body?.businessId || '');
      const status = String(req.body?.status || 'NOVO');
      if (!businessId) return res.status(400).json({ error: 'businessId é obrigatório' });
      if (!LEAD_STATUSES.has(status)) return res.status(400).json({ error: 'status inválido' });
      const team = await getTeamContext(identity.uid).catch(() => null);
      if (team?.pipelineMode === 'shared') {
        // Shared pipeline: if a teammate already tracks this business, update that lead instead of creating a duplicate.
        const existing = await appDataRequest<Array<{ user_uid: string }>>(
          `user_leads?workspace_id=eq.${dbValue(team.workspaceId)}&business_id=eq.${dbValue(businessId)}&select=user_uid&limit=1`
        );
        if (existing[0] && existing[0].user_uid !== identity.uid) {
          const snapshot = req.body?.business && typeof req.body.business === 'object' ? req.body.business : undefined;
          await appDataRequest(`user_leads?user_uid=eq.${dbValue(existing[0].user_uid)}&business_id=eq.${dbValue(businessId)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              status,
              notes: String(req.body?.notes || '').slice(0, 10000),
              ...(snapshot ? { business_snapshot: snapshot } : {}),
              updated_at: new Date().toISOString(),
            }),
          });
          return res.status(200).json({ success: true });
        }
      }
      await appDataRequest('user_leads?on_conflict=user_uid,business_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          user_uid: identity.uid,
          workspace_id: workspaceId,
          business_id: businessId,
          status,
          notes: String(req.body?.notes || '').slice(0, 10000),
          business_snapshot: req.body?.business && typeof req.body.business === 'object' ? req.body.business : null,
        }),
      });
      return res.status(200).json({ success: true });
    }

    if (action === 'favorite') {
      const businessId = String(req.body?.businessId || '');
      const isFavorite = Boolean(req.body?.isFavorite);
      if (!businessId) return res.status(400).json({ error: 'businessId é obrigatório' });
      if (isFavorite) {
        const business = req.body?.business && typeof req.body.business === 'object' ? req.body.business : null;
        await appDataRequest('favorites?on_conflict=user_uid,business_id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({
            user_uid: identity.uid,
            workspace_id: workspaceId,
            business_id: businessId,
            category: business?.category || null,
            business_snapshot: business,
          }),
        });
      } else {
        await appDataRequest(`favorites?user_uid=eq.${dbValue(identity.uid)}&business_id=eq.${dbValue(businessId)}`, {
          method: 'DELETE', headers: { Prefer: 'return=minimal' },
        });
      }
      return res.status(200).json({ success: true });
    }

    if (action === 'save-route') {
      const stops = Array.isArray(req.body?.stops) ? req.body.stops.slice(0, 25) : [];
      let route = await getActiveRoute(identity.uid);
      if (!route) route = await createActiveRoute(identity.uid, workspaceId);
      if (!route?.id) throw new Error('Não foi possível criar rota');
      await appDataRequest(`visit_route_stops?route_id=eq.${dbValue(route.id)}`, {
        method: 'DELETE', headers: { Prefer: 'return=minimal' },
      });
      const rows = stops.map((stop: any, position: number) => ({
        route_id: route!.id,
        business_id: stop?.business?.id,
        position,
        visit_status: ['PENDENTE', 'VISITADO', 'PULADO'].includes(stop?.visitStatus) ? stop.visitStatus : 'PENDENTE',
        business_snapshot: stop?.business,
        added_at: stop?.addedAt ? new Date(stop.addedAt).toISOString() : new Date().toISOString(),
      })).filter((stop: any) => stop.business_id && stop.business_snapshot);
      if (rows.length > 0) {
        await appDataRequest('visit_route_stops', {
          method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(rows),
        });
      }
      await appDataRequest(`visit_routes?id=eq.${dbValue(route.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ updated_at: new Date().toISOString() }),
      });
      return res.status(200).json({ success: true });
    }

    if (action === 'recommendation-event') {
      const eventType = String(req.body?.eventType || '');
      if (!RECOMMENDATION_EVENTS.has(eventType)) return res.status(400).json({ error: 'eventType inválido' });
      await appDataRequest('recommendation_events', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          user_uid: identity.uid,
          workspace_id: workspaceId,
          event_type: eventType,
          business_id: req.body?.businessId || null,
          category: req.body?.category || null,
          query: req.body?.query || null,
          location: req.body?.location || null,
          metadata: req.body?.metadata && typeof req.body.metadata === 'object' ? req.body.metadata : {},
        }),
      });
      return res.status(201).json({ success: true });
    }

    if (action === 'save-settings') {
      const autoEnrich = req.body?.autoEnrich;
      const resultsBatchSize = Number(req.body?.resultsBatchSize);
      const body: Record<string, unknown> = { user_uid: identity.uid };
      if (typeof autoEnrich === 'boolean') body.auto_enrich = autoEnrich;
      if ([30, 60, 100].includes(resultsBatchSize)) body.results_batch_size = resultsBatchSize;
      await appDataRequest('user_settings?on_conflict=user_uid', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(body),
      });
      return res.status(200).json({ success: true });
    }

    if (action === 'business-feedback') {
      await saveBusinessFeedback({
        userUid: identity.uid,
        userEmail: identity.email || null,
        businessId: req.body?.businessId,
        business: req.body?.business,
        displayed: req.body?.displayed,
        rating: req.body?.rating,
        issues: req.body?.issues,
      });
      return res.status(200).json({ success: true });
    }

    if (action === 'get-profile') {
      return res.status(200).json(await getUserProfile(identity.uid));
    }

    if (action === 'save-profile') {
      await saveUserProfileData(identity.uid, {
        outreach: req.body?.outreach,
        brand: req.body?.brand,
        logo: req.body?.logo,
        hasLogo: 'logo' in (req.body || {}),
      });
      return res.status(200).json({ success: true, ...(await getUserProfile(identity.uid)) });
    }

    if (action === 'team-overview') return res.status(200).json(await getTeamOverview(identity.uid));
    if (action === 'team-invite') return res.status(200).json(await createInvite(identity, req.body?.email));
    if (action === 'team-invite-renew') return res.status(200).json(await renewInvite(identity, String(req.body?.inviteId || '')));
    if (action === 'team-invite-revoke') return res.status(200).json(await revokeInvite(identity.uid, String(req.body?.inviteId || '')));
    if (action === 'team-invite-preview') return res.status(200).json(await previewInvite(identity, String(req.body?.token || '')));
    if (action === 'team-invite-accept') return res.status(200).json(await acceptInvite(identity, String(req.body?.token || '')));
    if (action === 'team-member-remove') return res.status(200).json(await removeMember(identity.uid, String(req.body?.memberUid || ''), req.body?.keepLeads !== false));
    if (action === 'team-member-admin') return res.status(200).json(await setMemberAdmin(identity.uid, String(req.body?.memberUid || ''), req.body?.admin === true));
    if (action === 'team-leave') return res.status(200).json(await leaveTeam(identity.uid));
    if (action === 'team-settings') return res.status(200).json(await setPipelineMode(identity.uid, req.body?.pipelineMode));
    if (action === 'team-seats') return res.status(200).json(await setExtraSeats(identity.uid, req.body?.extraSeats));
    if (action === 'workspace-insights') return res.status(200).json(await getWorkspaceInsights(identity.uid, req.body?.days, req.body?.language));

    if (action === 'chest-status') return res.status(200).json(await getChestDeck(identity.uid));
    if (action === 'chest-open') return res.status(200).json(await openChest(identity.uid, workspaceId, req.body?.candidates));

    if (action === 'notification-prefs-get') return res.status(200).json(await getNotificationPrefs(identity.uid));
    if (action === 'notification-prefs-save') return res.status(200).json(await saveNotificationPrefs(identity.uid, { businessAlerts: req.body?.businessAlerts, productEmails: req.body?.productEmails }));

    if (action === 'alert-list') return res.status(200).json(await listAlerts(identity.uid));
    if (action === 'alert-create') return res.status(200).json({ alert: await createAlert(identity.uid, req.body), ...(await listAlerts(identity.uid)) });
    if (action === 'alert-toggle') return res.status(200).json(await updateAlert(identity.uid, String(req.body?.id || ''), { enabled: req.body?.enabled !== false }));
    if (action === 'alert-delete') return res.status(200).json(await deleteAlert(identity.uid, String(req.body?.id || '')));

    if (action === 'flight-status') return res.status(200).json(await getFlightStatus(identity.uid));
    if (action === 'flight-start') {
      await assertFeatureEnabled(identity.uid, 'flight');
      return res.status(200).json(await startFlight(identity.uid));
    }
    if (action === 'flight-tick') {
      await assertFeatureEnabled(identity.uid, 'flight');
      return res.status(200).json(await tickFlight(identity.uid));
    }

    if (action === 'demo-site-get') {
      return res.status(200).json(await getDemoSiteForBusiness(identity.uid, String(req.body?.businessId || '')));
    }

    if (action === 'demo-site-create') {
      await assertFeatureEnabled(identity.uid, 'demo_sites');
      const site = await createOrRegenerateDemoSite(identity.uid, req.body);
      return res.status(200).json({ site, ...(await getDemoSiteForBusiness(identity.uid, site ? String(req.body?.business?.id) : '')) });
    }

    if (action === 'demo-site-style') {
      const businessId = String(req.body?.businessId || '');
      await changeDemoSiteStyle(identity.uid, businessId, {
        style: req.body?.style ? String(req.body.style) : undefined,
        layout: req.body?.layout ? String(req.body.layout) : undefined,
        variant: req.body?.variant,
      });
      return res.status(200).json(await getDemoSiteForBusiness(identity.uid, businessId));
    }

    if (action === 'demo-site-draft-get') {
      return res.status(200).json(await getDemoDraft(identity.uid, String(req.body?.businessId || '')));
    }

    if (action === 'demo-site-draft-save') {
      return res.status(200).json(await saveDemoDraft(identity.uid, String(req.body?.businessId || ''), req.body?.data));
    }

    if (action === 'demo-site-publish') {
      return res.status(200).json(await publishDemoDraft(identity.uid, String(req.body?.businessId || '')));
    }

    if (action === 'demo-site-discard') {
      return res.status(200).json(await discardDemoDraft(identity.uid, String(req.body?.businessId || '')));
    }

    if (action === 'demo-site-logo') {
      return res.status(200).json(await setDemoLogo(identity.uid, String(req.body?.businessId || ''), req.body?.logo));
    }

    if (action === 'demo-site-slug-check') {
      return res.status(200).json(await checkDemoSlug(identity.uid, String(req.body?.businessId || ''), req.body?.slug));
    }

    if (action === 'demo-site-rename') {
      return res.status(200).json(await renameDemoSite(identity.uid, String(req.body?.businessId || ''), req.body?.slug));
    }

    if (action === 'demo-site-delete') {
      await deleteDemoSite(identity.uid, String(req.body?.businessId || ''));
      return res.status(200).json({ success: true });
    }

    if (action === 'recent-business') {
      const businessId = String(req.body?.businessId || '');
      if (!businessId) return res.status(400).json({ error: 'businessId é obrigatório' });
      await appDataRequest('recent_businesses?on_conflict=user_uid,business_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          user_uid: identity.uid,
          business_id: businessId,
          business_snapshot: req.body?.business && typeof req.body.business === 'object' ? req.body.business : null,
          viewed_at: new Date().toISOString(),
        }),
      });
      return res.status(200).json({ success: true });
    }

    if (action === 'generated-message') {
      const message = String(req.body?.message || '').trim();
      if (!message) return res.status(400).json({ error: 'message é obrigatória' });
      await appDataRequest('generated_messages', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          user_uid: identity.uid,
          workspace_id: workspaceId,
          business_id: req.body?.businessId || null,
          business_name: req.body?.businessName || null,
          message: message.slice(0, 20000),
          source: req.body?.source || null,
          model: req.body?.model || null,
        }),
      });
      return res.status(201).json({ success: true });
    }

    if (action === 'usage') {
      const counter = String(req.body?.counter || '');
      if (!['analyses', 'ai_messages', 'recommendation_refreshes'].includes(counter)) {
        return res.status(400).json({ error: 'contador inválido' });
      }
      await incrementUsage(identity.uid, counter as 'analyses' | 'ai_messages' | 'recommendation_refreshes');
      return res.status(200).json({ success: true });
    }

    return res.status(400).json({ error: 'Ação inválida' });
  } catch (error: any) {
    const statusCode = Number(error?.statusCode || 500);
    console.error('[API /api/leads]:', error?.message || error);
    return res.status(statusCode).json(publicError(error, statusCode));
  }
}
