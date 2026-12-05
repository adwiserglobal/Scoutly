import { appDataRequest, dbValue } from './appDataService.js';
import { getCreditStatus } from './entitlementService.js';

const FLASH_PROMO_LEDGER_QUERY = '__scoutly_credit_flash_promo_v1__';
const BLACK_FRIDAY_LEDGER_QUERY = '__scoutly_black_friday_pro_v1__';
const FLASH_PROMO_EVENT_TYPE = 'search';
const FLASH_PROMO_DURATION_MS = 12 * 60 * 60 * 1000;
const FLASH_PROMO_PRICE_CENTS = 3599;
const BLACK_FRIDAY_PRICE_CENTS = 1299;

export type FlashPromoStatus = {
  eligible: boolean;
  active: boolean;
  startsAt: string | null;
  expiresAt: string | null;
  remainingSeconds: number;
  offerPriceCents: number;
  firstMonthOnly: true;
  reason:
    | 'active'
    | 'waiting_for_first_two'
    | 'missed_offer_threshold'
    | 'expired'
    | 'not_free'
    | 'prior_pro'
    | 'scheduled';
};

type SubscriptionRow = {
  provider?: string | null;
  plan?: string | null;
  status?: string | null;
  current_period_end?: string | null;
  provider_customer_id?: string | null;
  provider_subscription_id?: string | null;
};

function httpError(message: string, statusCode: number, code: string): never {
  throw Object.assign(new Error(message), { statusCode, code });
}

function requireStripeSecret() {
  const secret = String(process.env.STRIPE_SECRET_KEY || '').trim();
  if (!secret) httpError('STRIPE_SECRET_KEY não configurada.', 503, 'STRIPE_NOT_CONFIGURED');
  return secret;
}

function normalProPriceId() {
  const price = String(process.env.STRIPE_PRICE_PRO || '').trim();
  if (!price.startsWith('price_')) {
    httpError('Preço padrão do Scoutly Pro não configurado.', 503, 'PRO_PRICE_NOT_CONFIGURED');
  }
  return price;
}

async function stripeJson<T>(
  path: string,
  init: RequestInit = {},
  options: { allow404?: boolean } = {},
): Promise<T | null> {
  const secret = requireStripeSecret();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${secret}`);

  const response = await fetch(`https://api.stripe.com/v1/${path.replace(/^\//, '')}`, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(12000),
  });

  if (options.allow404 && response.status === 404) return null;

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    httpError(
      data?.error?.message || `Stripe HTTP ${response.status}`,
      response.status >= 500 ? 502 : 400,
      'STRIPE_REQUEST_FAILED',
    );
  }
  return data as T;
}

async function getSubscriptionRow(userUid: string): Promise<SubscriptionRow | null> {
  const rows = await appDataRequest<SubscriptionRow[]>(
    `subscriptions?user_uid=eq.${dbValue(userUid)}` +
      '&select=provider,plan,status,current_period_end,provider_customer_id,provider_subscription_id&limit=1'
  );
  return rows[0] || null;
}

function priceIdFromInvoiceLine(line: any): string {
  return String(
    line?.price?.id ||
      line?.price ||
      line?.pricing?.price_details?.price ||
      line?.plan?.id ||
      line?.plan ||
      ''
  ).trim();
}

export async function hasPurchasedProBefore(userUid: string) {
  const subscription = await getSubscriptionRow(userUid);
  const normalPrice = normalProPriceId();

  // Only a real Scoutly Pro purchase disqualifies the first-purchase offer.
  if (String(subscription?.plan || '').toLowerCase() === 'pro' && subscription?.provider_subscription_id) {
    return true;
  }

  const customerId = String(subscription?.provider_customer_id || '').trim();
  if (!customerId.startsWith('cus_')) return false;

  const params = new URLSearchParams({
    customer: customerId,
    status: 'paid',
    limit: '100',
  });
  const invoices = await stripeJson<any>(`invoices?${params.toString()}`);
  const rows = Array.isArray(invoices?.data) ? invoices.data : [];

  for (const invoice of rows) {
    const lines = Array.isArray(invoice?.lines?.data) ? invoice.lines.data : [];
    if (lines.some((line: any) => priceIdFromInvoiceLine(line) === normalPrice)) {
      return true;
    }
  }

  return false;
}

async function getFlashLedgerRow(userUid: string) {
  const rows = await appDataRequest<Array<{ id: string; created_at: string; metadata?: Record<string, unknown> | null }>>(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}` +
      `&event_type=eq.${dbValue(FLASH_PROMO_EVENT_TYPE)}` +
      `&query=eq.${dbValue(FLASH_PROMO_LEDGER_QUERY)}` +
      '&select=id,created_at,metadata&order=created_at.asc,id.asc&limit=1'
  );
  return rows[0] || null;
}

async function getBlackFridayLedgerRow(userUid: string) {
  const rows = await appDataRequest<Array<{ id: string; created_at: string; metadata?: Record<string, unknown> | null }>>(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}` +
      `&event_type=eq.${dbValue(FLASH_PROMO_EVENT_TYPE)}` +
      `&query=eq.${dbValue(BLACK_FRIDAY_LEDGER_QUERY)}` +
      '&select=id,created_at,metadata&order=created_at.asc,id.asc&limit=1'
  );
  return rows[0] || null;
}

async function createFlashLedgerRow(userUid: string, workspaceId: string) {
  await appDataRequest('recommendation_events', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      user_uid: userUid,
      workspace_id: workspaceId,
      event_type: FLASH_PROMO_EVENT_TYPE,
      query: FLASH_PROMO_LEDGER_QUERY,
      metadata: {
        scoutly_ledger: true,
        kind: 'flash_pro_first_purchase',
        offer_price_cents: FLASH_PROMO_PRICE_CENTS,
        duration_hours: 12,
      },
    }),
  });
  return getFlashLedgerRow(userUid);
}

function statusFromStart(
  startsAt: string,
  offerPriceCents = FLASH_PROMO_PRICE_CENTS,
  durationHours = FLASH_PROMO_DURATION_MS / (60 * 60 * 1000),
): FlashPromoStatus {
  const startMs = new Date(startsAt).getTime();
  const safeDurationHours = Number.isFinite(durationHours)
    ? Math.max(1, Math.min(72, Math.floor(durationHours)))
    : 12;
  const expiresMs = startMs + safeDurationHours * 60 * 60 * 1000;
  const now = Date.now();
  const validStart = Number.isFinite(startMs);
  const scheduled = validStart && startMs > now;
  const active = validStart && startMs <= now && expiresMs > now;

  return {
    eligible: scheduled || active,
    active,
    startsAt,
    expiresAt: new Date(expiresMs).toISOString(),
    remainingSeconds: active ? Math.max(0, Math.ceil((expiresMs - now) / 1000)) : 0,
    offerPriceCents,
    firstMonthOnly: true,
    reason: scheduled ? 'scheduled' : active ? 'active' : 'expired',
  };
}

function inactiveStatus(
  reason: FlashPromoStatus['reason'],
  offerPriceCents = FLASH_PROMO_PRICE_CENTS,
): FlashPromoStatus {
  return {
    eligible: false,
    active: false,
    startsAt: null,
    expiresAt: null,
    remainingSeconds: 0,
    offerPriceCents,
    firstMonthOnly: true,
    reason,
  };
}

export async function getFlashPromoStatus(userUid: string, workspaceId: string) {
  const [access, subscription, blackFriday] = await Promise.all([
    getCreditStatus(userUid),
    getSubscriptionRow(userUid),
    getBlackFridayLedgerRow(userUid),
  ]);

  if (blackFriday?.created_at) {
    const hasStripeSubscriptionHistory = Boolean(
      subscription?.provider === 'stripe' && subscription?.provider_subscription_id
    );
    const manualProTrialActive = Boolean(
      subscription?.provider === 'manual' &&
      String(subscription?.plan || '').toLowerCase() === 'pro' &&
      String(subscription?.status || '').toLowerCase() === 'active' &&
      subscription?.current_period_end &&
      new Date(subscription.current_period_end).getTime() > Date.now()
    );

    if (hasStripeSubscriptionHistory || access.isDeveloper || (!access.isFree && !manualProTrialActive)) {
      return inactiveStatus('not_free', BLACK_FRIDAY_PRICE_CENTS);
    }

    const metadata = blackFriday.metadata || {};
    const offerPrice = Number(metadata.offer_price_cents) || BLACK_FRIDAY_PRICE_CENTS;
    const durationHours = Number(metadata.duration_hours) || 12;
    const startsAt = String(metadata.offer_starts_at || metadata.trial_ends_at || blackFriday.created_at);
    return statusFromStart(startsAt, offerPrice, durationHours);
  }

  if (!access.isFree || access.isDeveloper) return inactiveStatus('not_free');

  const existing = await getFlashLedgerRow(userUid);
  if (existing?.created_at) {
    const metadata = existing.metadata || {};
    return statusFromStart(
      existing.created_at,
      Number(metadata.offer_price_cents) || FLASH_PROMO_PRICE_CENTS,
      Number(metadata.duration_hours) || 12,
    );
  }

  if (access.monthlyUsed < 2) return inactiveStatus('waiting_for_first_two');
  if (access.monthlyUsed > 2) return inactiveStatus('missed_offer_threshold');

  if (await hasPurchasedProBefore(userUid)) return inactiveStatus('prior_pro');

  const created = await createFlashLedgerRow(userUid, workspaceId);
  if (!created?.created_at) {
    httpError('Não foi possível liberar sua Flash Promo agora.', 409, 'FLASH_PROMO_START_FAILED');
  }
  return statusFromStart(
    created.created_at,
    Number(created.metadata?.offer_price_cents) || FLASH_PROMO_PRICE_CENTS,
    Number(created.metadata?.duration_hours) || 12,
  );
}

async function ensureFlashCoupon(normalPrice: any, targetFirstMonthCents: number) {
  const normalAmount = Number(normalPrice?.unit_amount);
  const currency = String(normalPrice?.currency || '').toLowerCase();

  if (!Number.isInteger(targetFirstMonthCents) || targetFirstMonthCents <= 0) {
    httpError('Preço promocional inválido.', 409, 'FLASH_PROMO_PRICE_INVALID');
  }
  if (!Number.isInteger(normalAmount) || normalAmount <= targetFirstMonthCents) {
    httpError('O preço padrão do Pro não permite aplicar esta promoção.', 409, 'FLASH_PROMO_PRICE_INVALID');
  }
  if (currency !== 'brl') {
    httpError('A Flash Promo exige o preço do Pro em BRL.', 409, 'FLASH_PROMO_CURRENCY_MISMATCH');
  }

  const amountOff = normalAmount - targetFirstMonthCents;
  const safeNormalSuffix = String(normalPrice?.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-14);
  const couponId = `scoutly_flash_${safeNormalSuffix}_${targetFirstMonthCents}_v3`;

  const existing = await stripeJson<any>(`coupons/${encodeURIComponent(couponId)}`, {}, { allow404: true });
  if (existing?.valid !== false && existing?.id) return existing;

  const params = new URLSearchParams();
  params.set('id', couponId);
  params.set('duration', 'once');
  params.set('amount_off', String(amountOff));
  params.set('currency', currency);
  const isBlackFriday = targetFirstMonthCents === BLACK_FRIDAY_PRICE_CENTS;
  params.set('name', isBlackFriday ? 'Scoutly Black Friday — Pro primeiro mês' : 'Scoutly Flash Promo — Pro primeiro mês');
  params.set('metadata[scoutly_campaign]', isBlackFriday ? 'black_friday_reactivation' : 'flash_promo_v3');
  params.set('metadata[target_first_month_cents]', String(targetFirstMonthCents));
  params.set('metadata[base_pro_price]', String(normalPrice?.id || ''));

  try {
    return await stripeJson<any>('coupons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
  } catch (error: any) {
    const raced = await stripeJson<any>(`coupons/${encodeURIComponent(couponId)}`, {}, { allow404: true });
    if (raced?.id) return raced;
    throw error;
  }
}

export async function createFlashPromoCheckout(options: {
  userUid: string;
  email: string | null;
  workspaceId: string;
  origin: string;
}) {
  const promo = await getFlashPromoStatus(options.userUid, options.workspaceId);
  if (!promo.active || !promo.expiresAt) {
    httpError('Sua Scoutly Flash Promo não está mais disponível.', 409, 'FLASH_PROMO_UNAVAILABLE');
  }

  if (await hasPurchasedProBefore(options.userUid)) {
    httpError('Esta promoção é válida apenas na primeira compra do Scoutly Pro.', 409, 'FLASH_PROMO_FIRST_PRO_ONLY');
  }

  const normalPriceId = normalProPriceId();
  const [normalPrice, subscription] = await Promise.all([
    stripeJson<any>(`prices/${encodeURIComponent(normalPriceId)}`),
    getSubscriptionRow(options.userUid),
  ]);

  if (normalPrice?.active === false) {
    httpError('A Flash Promo está temporariamente indisponível.', 409, 'FLASH_PROMO_PRICE_INACTIVE');
  }
  if (normalPrice?.recurring?.interval !== 'month') {
    httpError('O Scoutly Pro precisa estar configurado como plano mensal.', 409, 'PRO_PRICE_INTERVAL_INVALID');
  }

  const coupon = await ensureFlashCoupon(normalPrice, promo.offerPriceCents);
  if (!coupon?.id) httpError('Não foi possível preparar o desconto da Flash Promo.', 502, 'FLASH_PROMO_COUPON_FAILED');

  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('line_items[0][price]', normalPriceId);
  params.set('line_items[0][quantity]', '1');
  params.set('discounts[0][coupon]', String(coupon.id));
  params.set('success_url', `${options.origin}/dashboard?billing=success&flash=1&session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${options.origin}/dashboard?billing=cancel&flash=1`);
  params.set('client_reference_id', options.userUid);
  params.set('metadata[firebase_uid]', options.userUid);
  params.set('metadata[plan]', 'pro');
  params.set('metadata[flash_promo]', 'true');
  params.set('metadata[flash_campaign]', promo.offerPriceCents === BLACK_FRIDAY_PRICE_CENTS ? 'black_friday_reactivation' : 'flash_promo');
  params.set('metadata[flash_promo_expires_at]', promo.expiresAt);
  params.set('metadata[flash_target_first_month_cents]', String(promo.offerPriceCents));
  params.set('subscription_data[metadata][firebase_uid]', options.userUid);
  params.set('subscription_data[metadata][plan]', 'pro');
  params.set('subscription_data[metadata][flash_promo]', 'true');
  params.set('subscription_data[metadata][flash_campaign]', promo.offerPriceCents === BLACK_FRIDAY_PRICE_CENTS ? 'black_friday_reactivation' : 'flash_promo');
  params.set('subscription_data[metadata][flash_target_first_month_cents]', String(promo.offerPriceCents));

  const customerId = String(subscription?.provider_customer_id || '').trim();
  if (customerId.startsWith('cus_')) params.set('customer', customerId);
  else if (options.email) params.set('customer_email', options.email);

  const expiresMs = new Date(promo.expiresAt).getTime();
  if (expiresMs - Date.now() >= 31 * 60 * 1000) {
    params.set('expires_at', String(Math.floor(expiresMs / 1000)));
  }

  const session = await stripeJson<any>('checkout/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  if (!session?.url) httpError('A Stripe não retornou uma URL de checkout.', 502, 'FLASH_PROMO_CHECKOUT_FAILED');

  try {
    await appDataRequest('recommendation_events', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        user_uid: options.userUid,
        workspace_id: options.workspaceId,
        event_type: 'search',
        query: '__scoutly_billing_checkout_started_v1__',
        metadata: {
          kind: 'billing_funnel',
          event: 'checkout_started',
          plan: 'pro',
          offer: 'flash_promo',
          offer_price_cents: promo.offerPriceCents,
        },
      }),
    });
  } catch (error: any) {
    console.warn('[Flash Promo] Checkout analytics could not be recorded:', error?.message || error);
  }

  return {
    id: String(session.id || ''),
    url: String(session.url),
    expiresAt: promo.expiresAt,
    offerPriceCents: promo.offerPriceCents,
  };
}
