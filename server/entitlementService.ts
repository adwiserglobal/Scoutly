import { appDataRequest, dbValue } from './appDataService.js';
import { getSubscriptionAccess } from './subscriptionAccessService.js';
import { assertFeatureEnabled, getDisabledFeatures } from './accountAdminService.js';

export type ProductPlan = 'free' | 'go' | 'pro' | 'agency';

export type CreditStatus = {
  plan: ProductPlan;
  isFree: boolean;
  isUnlimited: boolean;
  isDeveloper: boolean;
  /** Scoutly core developers only (Agency developer allowlist): unlocks internal helper tools. */
  isCoreDeveloper?: boolean;
  remaining: number | null;
  dailyRemaining: number | null;
  dailyLimit: number | null;
  monthlyRemaining: number | null;
  monthlyLimit: number | null;
  monthlyUsed: number;
  bonusGranted?: number;
  bonusUsed?: number;
  bonusRemaining?: number;
  dailyUsed: number;
  resetsAt: string | null;
  monthlyResetsAt: string | null;
  aiDailyLimit: number | null;
  aiDailyUsed: number;
  aiDailyRemaining: number | null;
  recommendationsAllowed: boolean;
  aiAllowed: boolean;
  /** Features switched off for this account from Scoutly Internal. */
  disabledFeatures?: string[];
};

// recommendation_events has a legacy CHECK constraint that only accepts the
// original recommendation event types. Reuse the existing "search" type as a
// durable ledger transport and isolate credit rows with an exact sentinel in
// the query column. This keeps production compatible without requiring a DB
// migration before credit enforcement can work.
const LEDGER_EVENT_TYPE = 'search';
const BUSINESS_UNLOCK_LEDGER_QUERY = '__scoutly_credit_business_unlock__';
const FREE_CONTACT_UNLOCK_LEDGER_QUERY = '__scoutly_credit_free_contact_unlock_v1__';
const GO_CONTACT_UNLOCK_LEDGER_QUERY = '__scoutly_credit_go_contact_unlock_v1__';
const AI_CONVERSATION_LEDGER_QUERY = '__scoutly_credit_ai_conversation__';
const GO_PROMO_BONUS_GRANT_QUERY = '__scoutly_go_black_friday_bonus_grant_v1__';
const GO_PROMO_BONUS_USE_QUERY = '__scoutly_go_black_friday_bonus_unlock_v1__';
const GO_PROMO_BONUS_CREDITS = 15;
const PRO_EMAIL_BONUS_GRANT_QUERY = '__scoutly_campaign_pro_email_bonus_grant_v1__';
const PRO_EMAIL_BONUS_USE_QUERY = '__scoutly_campaign_pro_email_bonus_use_v1__';
const REFERRAL_BONUS_GRANT_QUERY = '__scoutly_referral_bonus_grant_v1__';
const REFERRAL_BONUS_USE_QUERY = '__scoutly_referral_bonus_use_v1__';
const REFERRAL_BONUS_CREDITS = 50;
const PRO_EMAIL_BONUS_CREDITS = 20;
const FREE_MONTHLY_CONTACT_LIMIT = 3;

function httpError(message: string, statusCode: number, code: string): never {
  throw Object.assign(new Error(message), { statusCode, code });
}

function normalizePlan(value: string): ProductPlan {
  if (value === 'go' || value === 'pro' || value === 'agency') return value;
  return 'free';
}

function utcDayWindow(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}

function utcMonthWindow(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start, end };
}

function validPeriod(startValue?: string | null, endValue?: string | null) {
  const start = startValue ? new Date(startValue) : null;
  const end = endValue ? new Date(endValue) : null;
  if (!start || !end || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return null;
  if (end.getTime() <= start.getTime()) return null;
  return { start, end };
}

async function listLedgerEvents(
  userUid: string,
  ledgerQuery: string,
  start: Date,
  end: Date,
  limit = 250,
): Promise<Array<{ id: string; created_at: string }>> {
  return appDataRequest<Array<{ id: string; created_at: string }>>(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}` +
      `&event_type=eq.${dbValue(LEDGER_EVENT_TYPE)}` +
      `&query=eq.${dbValue(ledgerQuery)}` +
      `&created_at=gte.${dbValue(start.toISOString())}` +
      `&created_at=lt.${dbValue(end.toISOString())}` +
      `&select=id,created_at&order=created_at.asc,id.asc&limit=${Math.max(1, Math.min(limit, 500))}`
  );
}

async function countLedgerEvents(userUid: string, ledgerQuery: string, start: Date, end: Date) {
  const rows = await listLedgerEvents(userUid, ledgerQuery, start, end, 250);
  return rows.length;
}


async function getGoPromoBonusCounts(userUid: string) {
  const start = new Date(0);
  const end = new Date('2100-01-01T00:00:00.000Z');
  const [grants, used] = await Promise.all([
    listLedgerEvents(userUid, GO_PROMO_BONUS_GRANT_QUERY, start, end, 5),
    countLedgerEvents(userUid, GO_PROMO_BONUS_USE_QUERY, start, end),
  ]);
  const granted = grants.length > 0 ? GO_PROMO_BONUS_CREDITS : 0;
  return { granted, used: Math.min(granted, used), remaining: Math.max(0, granted - used), start, end };
}

async function getReferralBonusCounts(userUid: string) {
  const start = new Date(0); const end = new Date('2100-01-01T00:00:00.000Z');
  const [grants, used] = await Promise.all([
    appDataRequest<Array<{ id: string }>>(`recommendation_events?user_uid=eq.${dbValue(userUid)}&event_type=eq.${dbValue(LEDGER_EVENT_TYPE)}&query=eq.${dbValue(REFERRAL_BONUS_GRANT_QUERY)}&select=id&limit=500`),
    countLedgerEvents(userUid, REFERRAL_BONUS_USE_QUERY, start, end),
  ]);
  const granted = grants.length * REFERRAL_BONUS_CREDITS;
  return { granted, used: Math.min(granted, used), remaining: Math.max(0, granted - used), start, end };
}

async function getProEmailBonusCounts(userUid: string) {
  const start = new Date(0);
  const end = new Date('2100-01-01T00:00:00.000Z');
  const [grants, used] = await Promise.all([
    listLedgerEvents(userUid, PRO_EMAIL_BONUS_GRANT_QUERY, start, end, 5),
    countLedgerEvents(userUid, PRO_EMAIL_BONUS_USE_QUERY, start, end),
  ]);
  const granted = grants.length > 0 ? PRO_EMAIL_BONUS_CREDITS : 0;
  return { granted, used: Math.min(granted, used), remaining: Math.max(0, granted - used), start, end };
}

/** Grants the one-time 20-credit Pro email campaign bonus after Stripe confirms payment. */
export async function grantReferralBonusCredits(userUid: string, workspaceId: string | null, referredUid: string, invoiceId: string) {
  const businessId = `__scoutly_referral_bonus__:${referredUid}`;
  const existing = await appDataRequest<Array<{ id: string }>>(`recommendation_events?user_uid=eq.${dbValue(userUid)}&event_type=eq.${dbValue(LEDGER_EVENT_TYPE)}&query=eq.${dbValue(REFERRAL_BONUS_GRANT_QUERY)}&business_id=eq.${dbValue(businessId)}&select=id&limit=1`);
  if (existing.length) return { granted: false, credits: REFERRAL_BONUS_CREDITS };
  await appDataRequest('recommendation_events', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ user_uid: userUid, workspace_id: workspaceId, event_type: LEDGER_EVENT_TYPE, business_id: businessId, query: REFERRAL_BONUS_GRANT_QUERY, metadata: { scoutly_ledger: true, kind: 'referral_bonus_grant', credits: REFERRAL_BONUS_CREDITS, referred_user_uid: referredUid, stripe_invoice_id: invoiceId } }) });
  return { granted: true, credits: REFERRAL_BONUS_CREDITS };
}

export async function grantProEmailCampaignBonusCredits(userUid: string, checkoutSessionId: string) {
  const existing = await appDataRequest<Array<{ id: string }>>(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}&event_type=eq.${dbValue(LEDGER_EVENT_TYPE)}` +
      `&query=eq.${dbValue(PRO_EMAIL_BONUS_GRANT_QUERY)}&select=id&limit=1`
  );
  if (existing.length) return { granted: false, credits: PRO_EMAIL_BONUS_CREDITS };
  const workspaces = await appDataRequest<Array<{ id: string }>>(
    `workspaces?owner_uid=eq.${dbValue(userUid)}&select=id&limit=1`
  );
  if (!workspaces[0]?.id) throw new Error('Workspace do usuário não encontrado para registrar os créditos bônus.');
  await appDataRequest('recommendation_events', {
    method: 'POST', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      user_uid: userUid, workspace_id: workspaces[0].id, event_type: LEDGER_EVENT_TYPE,
      business_id: '__scoutly_pro_email_bonus_award__', query: PRO_EMAIL_BONUS_GRANT_QUERY,
      metadata: { scoutly_ledger: true, kind: 'pro_email_campaign_bonus_grant', credits: PRO_EMAIL_BONUS_CREDITS,
        checkout_session_id: checkoutSessionId, source: 'stripe_checkout_completed' },
    }),
  });
  return { granted: true, credits: PRO_EMAIL_BONUS_CREDITS };
}

export async function grantGoPromoBonusCredits(userUid: string, checkoutSessionId: string) {
  const existing = await appDataRequest<Array<{ id: string }>>(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}` +
      `&event_type=eq.${dbValue(LEDGER_EVENT_TYPE)}` +
      `&query=eq.${dbValue(GO_PROMO_BONUS_GRANT_QUERY)}&select=id&limit=1`
  );
  if (existing.length) return { granted: false, credits: GO_PROMO_BONUS_CREDITS };

  const workspaces = await appDataRequest<Array<{ id: string }>>(
    `workspaces?owner_uid=eq.${dbValue(userUid)}&select=id&limit=1`
  );
  if (!workspaces[0]?.id) {
    throw new Error('Workspace do usuário não encontrado para registrar os créditos bônus.');
  }
  await appDataRequest('recommendation_events', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      user_uid: userUid,
      workspace_id: workspaces[0].id,
      event_type: LEDGER_EVENT_TYPE,
      business_id: '__scoutly_go_black_friday_bonus_award__',
      query: GO_PROMO_BONUS_GRANT_QUERY,
      metadata: {
        scoutly_ledger: true,
        kind: 'go_black_friday_bonus_grant',
        credits: GO_PROMO_BONUS_CREDITS,
        checkout_session_id: checkoutSessionId,
        source: 'stripe_checkout_completed',
      },
    }),
  });
  return { granted: true, credits: GO_PROMO_BONUS_CREDITS };
}

async function deleteLedgerEvent(userUid: string, eventId: string) {
  await appDataRequest(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}&id=eq.${dbValue(eventId)}`,
    { method: 'DELETE', headers: { Prefer: 'return=minimal' } }
  ).catch(() => undefined);
}

/**
 * Unlimited plans (Pro/Agency) are not metered, but we still log the usage so the Workspace page can
 * show where the team's credits go. Best effort: a logging failure never blocks the user.
 */
async function recordUnmeteredUsage(options: {
  userUid: string;
  workspaceId: string;
  ledgerQuery: string;
  businessId?: string | null;
  plan: ProductPlan;
  source: string;
}) {
  try {
    if (options.businessId) {
      const since = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
      const recent = await appDataRequest<Array<{ id: string }>>(
        `recommendation_events?user_uid=eq.${dbValue(options.userUid)}&event_type=eq.${dbValue(LEDGER_EVENT_TYPE)}` +
          `&query=eq.${dbValue(options.ledgerQuery)}&business_id=eq.${dbValue(options.businessId)}` +
          `&created_at=gte.${dbValue(since)}&select=id&limit=1`
      );
      if (recent.length) return;
    }
    await appDataRequest('recommendation_events', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        user_uid: options.userUid,
        workspace_id: options.workspaceId,
        event_type: LEDGER_EVENT_TYPE,
        business_id: options.businessId || null,
        query: options.ledgerQuery,
        metadata: { plan: options.plan, source: options.source, scoutly_ledger: true, unmetered: true },
      }),
    });
  } catch (error: any) {
    console.warn('[Usage] could not log unmetered usage:', error?.message || error);
  }
}

async function reserveLimitedEvent(options: {
  userUid: string;
  workspaceId: string;
  ledgerQuery: string;
  businessId?: string | null;
  metadata?: Record<string, unknown>;
  windows: Array<{ start: Date; end: Date; limit: number; code: string; message: string }>;
}) {
  for (const window of options.windows) {
    const count = await countLedgerEvents(
      options.userUid,
      options.ledgerQuery,
      window.start,
      window.end,
    );
    if (count >= window.limit) {
      httpError(window.message, 402, window.code);
    }
  }

  const insertedRows = await appDataRequest<Array<{ id: string; created_at: string }>>(
    'recommendation_events?select=id,created_at',
    {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        user_uid: options.userUid,
        workspace_id: options.workspaceId,
        event_type: LEDGER_EVENT_TYPE,
        business_id: options.businessId || null,
        query: options.ledgerQuery,
        metadata: {
          ...(options.metadata || {}),
          scoutly_ledger: true,
        },
      }),
    }
  );

  const inserted = insertedRows[0];
  if (!inserted?.id) {
    httpError('Não foi possível reservar seu crédito.', 409, 'CREDIT_RESERVATION_FAILED');
  }

  // Post-insert verification closes the common multi-tab race: every request
  // must be among the first N deterministic ledger rows in each active window.
  for (const window of options.windows) {
    const rows = await listLedgerEvents(
      options.userUid,
      options.ledgerQuery,
      window.start,
      window.end,
      Math.min(window.limit + 25, 250),
    );
    const allowedIds = new Set(rows.slice(0, window.limit).map((row) => row.id));
    if (!allowedIds.has(inserted.id)) {
      await deleteLedgerEvent(options.userUid, inserted.id);
      httpError(window.message, 402, window.code);
    }
  }

  return inserted;
}

export async function getCreditStatus(userUid: string): Promise<CreditStatus> {
  const status = await computeCreditStatus(userUid);
  const disabled = await getDisabledFeatures(userUid);
  if (disabled.size === 0) return status;
  return {
    ...status,
    aiAllowed: status.aiAllowed && !disabled.has('ai'),
    recommendationsAllowed: status.recommendationsAllowed && !disabled.has('recommendations'),
    disabledFeatures: Array.from(disabled),
  };
}

async function computeCreditStatus(userUid: string): Promise<CreditStatus> {
  const access = await getSubscriptionAccess(userUid);
  const plan = normalizePlan(access.plan);
  const now = new Date();
  const day = utcDayWindow(now);
  const calendarMonth = utcMonthWindow(now);
  const billingPeriod = validPeriod(access.current_period_start, access.current_period_end);

  if (plan === 'pro' || plan === 'agency') {
    const promoBonus = await getProEmailBonusCounts(userUid);
    const referralBonus = await getReferralBonusCounts(userUid);
    return {
      plan,
      isFree: false,
      isUnlimited: true,
      isDeveloper: access.isDeveloper,
      isCoreDeveloper: access.isDeveloper && plan === 'agency',
      remaining: null,
      dailyRemaining: null,
      dailyLimit: null,
      monthlyRemaining: null,
      monthlyLimit: null,
      monthlyUsed: 0,
      bonusGranted: promoBonus.granted + referralBonus.granted,
      bonusUsed: promoBonus.used + referralBonus.used,
      bonusRemaining: promoBonus.remaining + referralBonus.remaining,
      dailyUsed: 0,
      resetsAt: null,
      monthlyResetsAt: null,
      aiDailyLimit: null,
      aiDailyUsed: 0,
      aiDailyRemaining: null,
      recommendationsAllowed: true,
      aiAllowed: true,
    };
  }

  if (plan === 'go') {
    const month = billingPeriod || calendarMonth;
    const [monthlyUsed, aiDailyUsed, bonus, emailBonus, referralBonus] = await Promise.all([
      countLedgerEvents(userUid, GO_CONTACT_UNLOCK_LEDGER_QUERY, month.start, month.end),
      countLedgerEvents(userUid, AI_CONVERSATION_LEDGER_QUERY, day.start, day.end),
      getGoPromoBonusCounts(userUid),
      getProEmailBonusCounts(userUid),
      getReferralBonusCounts(userUid),
    ]);
    const monthlyBaseRemaining = Math.max(0, 80 - monthlyUsed);
    const bonusGranted = bonus.granted + emailBonus.granted + referralBonus.granted;
    const bonusUsed = bonus.used + emailBonus.used + referralBonus.used;
    const bonusRemaining = bonus.remaining + emailBonus.remaining + referralBonus.remaining;
    const totalRemaining = monthlyBaseRemaining + bonusRemaining;
    return {
      plan,
      isFree: false,
      isUnlimited: false,
      isDeveloper: false,
      remaining: totalRemaining,
      dailyRemaining: null,
      dailyLimit: null,
      monthlyRemaining: totalRemaining,
      monthlyLimit: 80 + bonusGranted,
      monthlyUsed,
      bonusGranted,
      bonusUsed,
      bonusRemaining,
      dailyUsed: 0,
      resetsAt: null,
      monthlyResetsAt: month.end.toISOString(),
      aiDailyLimit: 10,
      aiDailyUsed,
      aiDailyRemaining: Math.max(0, 10 - aiDailyUsed),
      recommendationsAllowed: true,
      aiAllowed: true,
    };
  }

  const [monthlyUsed, emailBonus, referralBonus] = await Promise.all([
    countLedgerEvents(userUid, FREE_CONTACT_UNLOCK_LEDGER_QUERY, calendarMonth.start, calendarMonth.end),
    getProEmailBonusCounts(userUid),
    getReferralBonusCounts(userUid),
  ]);
  const monthlyRemaining = Math.max(0, FREE_MONTHLY_CONTACT_LIMIT - monthlyUsed) + emailBonus.remaining + referralBonus.remaining;

  return {
    plan: 'free',
    isFree: true,
    isUnlimited: false,
    isDeveloper: false,
    remaining: monthlyRemaining,
    dailyRemaining: null,
    dailyLimit: null,
    monthlyRemaining,
    monthlyLimit: FREE_MONTHLY_CONTACT_LIMIT + emailBonus.granted + referralBonus.granted,
    monthlyUsed,
    bonusGranted: emailBonus.granted + referralBonus.granted,
    bonusUsed: emailBonus.used + referralBonus.used,
    bonusRemaining: emailBonus.remaining + referralBonus.remaining,
    dailyUsed: 0,
    resetsAt: null,
    monthlyResetsAt: calendarMonth.end.toISOString(),
    aiDailyLimit: 0,
    aiDailyUsed: 0,
    aiDailyRemaining: 0,
    recommendationsAllowed: false,
    aiAllowed: false,
  };
}

export async function hasBusinessUnlockAccess(
  userUid: string,
  businessId: string,
): Promise<boolean> {
  const access = await getSubscriptionAccess(userUid);
  const plan = normalizePlan(access.plan);

  if (plan === 'pro' || plan === 'agency') return true;

  const now = new Date();
  const window = plan === 'go'
    ? validPeriod(access.current_period_start, access.current_period_end) || utcMonthWindow(now)
    : utcMonthWindow(now);
  const unlockLedgerQuery = plan === 'free'
    ? FREE_CONTACT_UNLOCK_LEDGER_QUERY
    : plan === 'go'
      ? GO_CONTACT_UNLOCK_LEDGER_QUERY
      : BUSINESS_UNLOCK_LEDGER_QUERY;

  const rows = await appDataRequest<Array<{ id: string }>>(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}` +
      `&event_type=eq.${dbValue(LEDGER_EVENT_TYPE)}` +
      `&query=eq.${dbValue(unlockLedgerQuery)}` +
      `&business_id=eq.${dbValue(businessId)}` +
      `&created_at=gte.${dbValue(window.start.toISOString())}` +
      `&created_at=lt.${dbValue(window.end.toISOString())}` +
      '&select=id&limit=1'
  );
  if (rows.length > 0) return true;

  if (plan === 'go' || plan === 'free') {
    const bonusRows = await appDataRequest<Array<{ id: string }>>(
      `recommendation_events?user_uid=eq.${dbValue(userUid)}` +
        `&event_type=eq.${dbValue(LEDGER_EVENT_TYPE)}` +
        `&query=in.(${dbValue(GO_PROMO_BONUS_USE_QUERY)},${dbValue(PRO_EMAIL_BONUS_USE_QUERY)},${dbValue(REFERRAL_BONUS_USE_QUERY)})` +
        `&business_id=eq.${dbValue(businessId)}&select=id&limit=1`
    );
    return bonusRows.length > 0;
  }

  return false;
}

export async function consumeBusinessCredit(
  userUid: string,
  workspaceId: string,
  businessId: string,
) {
  const access = await getSubscriptionAccess(userUid);
  const plan = normalizePlan(access.plan);

  if (plan === 'pro' || plan === 'agency') {
    await recordUnmeteredUsage({ userUid, workspaceId, ledgerQuery: BUSINESS_UNLOCK_LEDGER_QUERY, businessId, plan, source: 'business_open' });
    return getCreditStatus(userUid);
  }

  const now = new Date();
  const month = plan === 'go'
    ? validPeriod(access.current_period_start, access.current_period_end) || utcMonthWindow(now)
    : utcMonthWindow(now);

  if (plan === 'go') {
    const monthlyUsed = await countLedgerEvents(userUid, GO_CONTACT_UNLOCK_LEDGER_QUERY, month.start, month.end);
    if (monthlyUsed < 80) {
      await reserveLimitedEvent({
        userUid,
        workspaceId,
        ledgerQuery: GO_CONTACT_UNLOCK_LEDGER_QUERY,
        businessId,
        metadata: { plan: 'go', source: 'business_open', allowance_version: 1 },
        windows: [{
          start: month.start,
          end: month.end,
          limit: 80,
          code: 'MONTHLY_CREDIT_LIMIT',
          message: 'Você usou os 80 créditos do seu ciclo atual e os créditos bônus disponíveis.',
        }],
      });
      return getCreditStatus(userUid);
    }

    const bonus = await getGoPromoBonusCounts(userUid);
    if (bonus.remaining > 0) {
      await reserveLimitedEvent({
        userUid, workspaceId, ledgerQuery: GO_PROMO_BONUS_USE_QUERY, businessId,
        metadata: { plan: 'go', source: 'go_campaign_bonus_business_open' },
        windows: [{ start: bonus.start, end: bonus.end, limit: bonus.granted,
          code: 'MONTHLY_CREDIT_LIMIT', message: 'Você usou os créditos bônus disponíveis.' }],
      });
      return getCreditStatus(userUid);
    }
    const emailBonus = await getProEmailBonusCounts(userUid);
    if (emailBonus.remaining > 0) {
      await reserveLimitedEvent({
        userUid, workspaceId, ledgerQuery: PRO_EMAIL_BONUS_USE_QUERY, businessId,
        metadata: { plan: 'go', source: 'pro_email_campaign_bonus_business_open' },
        windows: [{ start: emailBonus.start, end: emailBonus.end, limit: emailBonus.granted,
          code: 'MONTHLY_CREDIT_LIMIT', message: 'Você usou os 20 créditos extras da campanha Pro.' }],
      });
      return getCreditStatus(userUid);
    }
    const referralBonus = await getReferralBonusCounts(userUid);
    if (referralBonus.remaining <= 0) httpError('Você usou todos os créditos disponíveis. Faça upgrade para continuar prospectando.', 402, 'MONTHLY_CREDIT_LIMIT');
    await reserveLimitedEvent({
      userUid, workspaceId, ledgerQuery: REFERRAL_BONUS_USE_QUERY, businessId,
      metadata: { plan: 'go', source: 'referral_bonus_business_open' },
      windows: [{ start: referralBonus.start, end: referralBonus.end, limit: referralBonus.granted,
        code: 'MONTHLY_CREDIT_LIMIT', message: 'Você usou os 50 créditos bônus de indicação.' }],
    });
    return getCreditStatus(userUid);
  }

  const monthlyUsed = await countLedgerEvents(userUid, FREE_CONTACT_UNLOCK_LEDGER_QUERY, month.start, month.end);
  if (monthlyUsed < FREE_MONTHLY_CONTACT_LIMIT) {
    await reserveLimitedEvent({
      userUid, workspaceId, ledgerQuery: FREE_CONTACT_UNLOCK_LEDGER_QUERY, businessId,
      metadata: { plan: 'free', source: 'business_open', allowance_version: 1 },
      windows: [{ start: month.start, end: month.end, limit: FREE_MONTHLY_CONTACT_LIMIT,
        code: 'MONTHLY_CREDIT_LIMIT', message: 'Você liberou os 3 contatos gratuitos deste mês. Escolha o Scoutly Go para continuar.' }],
    });
    return getCreditStatus(userUid);
  }
  const emailBonus = await getProEmailBonusCounts(userUid);
  if (emailBonus.remaining > 0) {
    await reserveLimitedEvent({
      userUid, workspaceId, ledgerQuery: PRO_EMAIL_BONUS_USE_QUERY, businessId,
      metadata: { plan: 'free', source: 'pro_email_campaign_bonus_business_open' },
      windows: [{ start: emailBonus.start, end: emailBonus.end, limit: emailBonus.granted,
        code: 'MONTHLY_CREDIT_LIMIT', message: 'Você usou os 20 créditos extras da campanha Pro.' }],
    });
    return getCreditStatus(userUid);
  }
  const referralBonus = await getReferralBonusCounts(userUid);
  if (referralBonus.remaining <= 0) httpError('Você liberou os 3 contatos gratuitos deste mês e usou todos os créditos extras disponíveis.', 402, 'MONTHLY_CREDIT_LIMIT');
  await reserveLimitedEvent({
    userUid, workspaceId, ledgerQuery: REFERRAL_BONUS_USE_QUERY, businessId,
    metadata: { plan: 'free', source: 'referral_bonus_business_open' },
    windows: [{ start: referralBonus.start, end: referralBonus.end, limit: referralBonus.granted,
      code: 'MONTHLY_CREDIT_LIMIT', message: 'Você usou os 50 créditos bônus de indicação.' }],
  });
  return getCreditStatus(userUid);
}

export async function consumeAiConversation(userUid: string, workspaceId: string) {
  await assertFeatureEnabled(userUid, 'ai');
  const access = await getSubscriptionAccess(userUid);
  const plan = normalizePlan(access.plan);

  if (plan === 'free') {
    httpError('A Scoutly AI é um recurso dos planos pagos.', 402, 'AI_REQUIRES_PAID_PLAN');
  }

  if (plan === 'pro' || plan === 'agency') {
    await recordUnmeteredUsage({ userUid, workspaceId, ledgerQuery: AI_CONVERSATION_LEDGER_QUERY, plan, source: 'scoutly_ai' });
    return getCreditStatus(userUid);
  }

  const day = utcDayWindow(new Date());
  await reserveLimitedEvent({
    userUid,
    workspaceId,
    ledgerQuery: AI_CONVERSATION_LEDGER_QUERY,
    metadata: { plan: 'go', source: 'scoutly_ai' },
    windows: [{
      start: day.start,
      end: day.end,
      limit: 10,
      code: 'DAILY_AI_LIMIT',
      message: 'Você atingiu o limite de 10 conversas com a Scoutly AI hoje. O limite renova à meia-noite UTC.',
    }],
  });
  return getCreditStatus(userUid);
}

export async function requireRecommendationsAccess(userUid: string) {
  await assertFeatureEnabled(userUid, 'recommendations');
  const status = await getCreditStatus(userUid);
  if (!status.recommendationsAllowed) {
    httpError('Recomendações inteligentes são um recurso dos planos pagos.', 402, 'RECOMMENDATIONS_REQUIRE_PAID_PLAN');
  }
  return status;
}
