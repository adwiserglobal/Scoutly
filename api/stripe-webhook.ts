import { createHmac, timingSafeEqual } from 'node:crypto';
import { appDataRequest, dbValue } from '../server/appDataService.js';
import { grantGoPromoBonusCredits, grantProEmailCampaignBonusCredits } from '../server/entitlementService.js';
import { recordReferralInvoicePaid } from '../server/referralService.js';
import {
  normalizePaidPlan,
  retrieveStripeSubscription,
  syncStripeSubscription,
} from '../server/stripeBillingService.js';

function verifyStripeSignature(rawBody: string, signatureHeader: string, secret: string) {
  const parts = signatureHeader.split(',').map((part) => part.trim());
  const timestamp = parts.find((part) => part.startsWith('t='))?.slice(2) || '';
  const signatures = parts
    .filter((part) => part.startsWith('v1='))
    .map((part) => part.slice(3))
    .filter(Boolean);

  if (!timestamp || signatures.length === 0) return false;

  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds)) return false;

  const age = Math.abs(Date.now() / 1000 - timestampSeconds);
  if (age > 300) return false;

  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');

  const expectedBuffer = Buffer.from(expected, 'utf8');

  return signatures.some((signature) => {
    const candidate = Buffer.from(signature, 'utf8');
    return candidate.length === expectedBuffer.length && timingSafeEqual(candidate, expectedBuffer);
  });
}

function stripeId(value: any): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  return typeof value?.id === 'string' ? value.id : null;
}

function invoiceSubscriptionId(invoice: any): string | null {
  return (
    stripeId(invoice?.subscription) ||
    stripeId(invoice?.parent?.subscription_details?.subscription) ||
    null
  );
}

function stripeEventIso(event: any): string {
  const seconds = Number(event?.created);
  return Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000).toISOString()
    : new Date().toISOString();
}

async function alreadyProcessed(eventId: string) {
  const rows = await appDataRequest<any[]>(
    `stripe_events?event_id=eq.${dbValue(eventId)}&select=event_id,status&limit=1`
  );
  return rows[0]?.status === 'processed';
}

async function notifyResendSubscriptionPaid(userUid: string, plan: string) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (!apiKey) throw new Error('RESEND_API_KEY não configurada para atualizar o status de pagamento.');
  const users = await appDataRequest<Array<{ email?: string | null }>>(
    `app_users?firebase_uid=eq.${dbValue(userUid)}&select=email&limit=1`
  );
  const email = String(users[0]?.email || '').trim();
  if (!email) throw new Error('E-mail do usuário não encontrado para atualizar o status de pagamento.');

  const contactResponse = await fetch(
    `https://api.resend.com/contacts/${encodeURIComponent(email)}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Scoutly/1.0',
      },
      body: JSON.stringify({ properties: { scoutly_paid_status: 'paid' } }),
      signal: AbortSignal.timeout(10000),
    }
  );

  // Contacts outside the marketing audience do not need the suppression property.
  if (contactResponse.status !== 404 && !contactResponse.ok) {
    const details = await contactResponse.text().catch(() => '');
    throw new Error(`Resend contact update HTTP ${contactResponse.status}: ${details.slice(0, 300)}`);
  }

  const eventResponse = await fetch('https://api.resend.com/events/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      event: 'scoutly.subscription.paid',
      email,
      payload: { user_uid: userUid, plan },
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!eventResponse.ok) {
    const details = await eventResponse.text().catch(() => '');
    throw new Error(`Resend conversion event HTTP ${eventResponse.status}: ${details.slice(0, 300)}`);
  }
}

const PRO_EMAIL_CAMPAIGN_PAID_QUERY = '__scoutly_campaign_pro_email_paid_v1__';

async function recordProEmailCampaignPurchase(userUid: string, checkoutSessionId: string) {
  const workspaces = await appDataRequest<Array<{ id: string }>>(
    `workspaces?owner_uid=eq.${dbValue(userUid)}&select=id&limit=1`
  );
  if (!workspaces[0]?.id) throw new Error('Workspace não encontrado para registrar a conversão da campanha.');
  const existing = await appDataRequest<Array<{ id: string }>>(
    `recommendation_events?user_uid=eq.${dbValue(userUid)}&event_type=eq.search&query=eq.${dbValue(PRO_EMAIL_CAMPAIGN_PAID_QUERY)}&select=id&limit=1`
  );
  if (existing.length) return;
  await appDataRequest('recommendation_events', {
    method: 'POST', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      user_uid: userUid, workspace_id: workspaces[0].id, event_type: 'search',
      business_id: '__scoutly_pro_email_campaign_purchase__', query: PRO_EMAIL_CAMPAIGN_PAID_QUERY,
      metadata: { kind: 'pro_email_campaign', event: 'paid', campaign: 'pro_email_dec7_999', checkout_session_id: checkoutSessionId },
    }),
  });
}

async function saveEvent(event: any, data: {
  userUid?: string | null;
  customerId?: string | null;
  subscriptionId?: string | null;
  status: 'processed' | 'failed';
  errorMessage?: string | null;
}) {
  await appDataRequest('stripe_events?on_conflict=event_id', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({
      event_id: String(event?.id || ''),
      event_type: String(event?.type || 'unknown'),
      user_uid: data.userUid || null,
      stripe_customer_id: data.customerId || null,
      stripe_subscription_id: data.subscriptionId || null,
      status: data.status,
      error_message: data.errorMessage || null,
      event_created_at: stripeEventIso(event),
      processed_at: new Date().toISOString(),
    }),
  });
}

export async function POST(request: Request) {
  const webhookSecret = String(process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    return Response.json({ error: 'STRIPE_WEBHOOK_SECRET não configurada' }, { status: 503 });
  }

  const rawBody = await request.text();
  const signature = request.headers.get('stripe-signature') || '';

  if (!verifyStripeSignature(rawBody, signature, webhookSecret)) {
    return Response.json({ error: 'Assinatura do webhook Stripe inválida' }, { status: 400 });
  }

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: 'Payload Stripe inválido' }, { status: 400 });
  }

  if (!event?.id || !event?.type) {
    return Response.json({ error: 'Evento Stripe inválido' }, { status: 400 });
  }

  try {
    if (await alreadyProcessed(String(event.id))) {
      return Response.json({ received: true, duplicate: true });
    }

    const object = event?.data?.object || {};
    let synced: any = null;
    let customerId = stripeId(object?.customer);
    let subscriptionId: string | null = null;

    if (event.type === 'checkout.session.completed') {
      subscriptionId = stripeId(object?.subscription);
      if (subscriptionId) {
        const subscription = await retrieveStripeSubscription(subscriptionId);
        synced = await syncStripeSubscription(subscription, {
          userUid: String(object?.client_reference_id || object?.metadata?.firebase_uid || '') || null,
          plan: normalizePaidPlan(object?.metadata?.plan),
          providerEventAt: stripeEventIso(event),
          providerEventId: String(event.id),
        });
        customerId = stripeId(subscription?.customer) || customerId;
        if (
          synced?.user_uid &&
          synced?.plan &&
          ['active', 'trialing', 'past_due'].includes(String(synced?.status || ''))
        ) {
          if (
            String(object?.metadata?.scoutly_go_promo || '') === 'black_friday_go_990_2026' &&
            normalizePaidPlan(object?.metadata?.plan) === 'go' &&
            ['paid', 'no_payment_required'].includes(String(object?.payment_status || ''))
          ) {
            await grantGoPromoBonusCredits(String(synced.user_uid), String(object?.id || ''));
          }
          if (
            String(object?.metadata?.scoutly_campaign || '') === 'pro_email_dec7_999' &&
            normalizePaidPlan(object?.metadata?.plan) === 'pro' &&
            ['paid', 'no_payment_required'].includes(String(object?.payment_status || ''))
          ) {
            const checkoutSessionId = String(object?.id || '');
            await grantProEmailCampaignBonusCredits(String(synced.user_uid), checkoutSessionId);
            await recordProEmailCampaignPurchase(String(synced.user_uid), checkoutSessionId);
          }
          await notifyResendSubscriptionPaid(String(synced.user_uid), String(synced.plan));
        }
      }
    } else if (
      event.type === 'customer.subscription.created' ||
      event.type === 'customer.subscription.updated' ||
      event.type === 'customer.subscription.deleted'
    ) {
      subscriptionId = stripeId(object?.id);
      synced = await syncStripeSubscription(object, {
        providerEventAt: stripeEventIso(event),
        providerEventId: String(event.id),
      });
      customerId = stripeId(object?.customer) || customerId;
    } else if (
      event.type === 'invoice.paid' ||
      event.type === 'invoice.payment_failed' ||
      event.type === 'invoice.payment_action_required'
    ) {
      subscriptionId = invoiceSubscriptionId(object);
      if (subscriptionId) {
        const subscription = await retrieveStripeSubscription(subscriptionId);
        synced = await syncStripeSubscription(subscription, {
          providerEventAt: stripeEventIso(event),
          providerEventId: String(event.id),
        });
        customerId = stripeId(subscription?.customer) || customerId;
        if (event.type === 'invoice.paid') {
          await recordReferralInvoicePaid(object, subscription);
        }
      }
    }

    await saveEvent(event, {
      userUid: synced?.user_uid || null,
      customerId: synced?.provider_customer_id || customerId,
      subscriptionId: synced?.provider_subscription_id || subscriptionId,
      status: 'processed',
    });

    return Response.json({ received: true });
  } catch (error: any) {
    console.error('[Stripe webhook]', event?.type, error?.message || error);

    try {
      await saveEvent(event, {
        customerId: stripeId(event?.data?.object?.customer),
        subscriptionId:
          stripeId(event?.data?.object?.subscription) ||
          stripeId(event?.data?.object?.id),
        status: 'failed',
        errorMessage: String(error?.message || error).slice(0, 500),
      });
    } catch (logError) {
      console.error('[Stripe webhook] Could not persist failed event:', logError);
    }

    return Response.json(
      { error: 'Não foi possível processar o evento Stripe' },
      { status: 500 }
    );
  }
}
