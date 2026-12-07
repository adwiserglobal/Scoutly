import { useEffect, useMemo, useState } from 'react';
import { Check, Clock3, X } from 'lucide-react';
import { BillingStatus, formatBRL, SCOUTLY_PLANS } from '../lib/billing';
import { CreditAccessStatus, createBillingPortalSession, createCheckoutSession, trackBillingEvent } from '../services/api';
import { getActiveLocale } from '../i18n/language';
import { createFlashPromoCheckout, fetchFlashPromoStatus, type FlashPromoStatus } from '../services/flashPromoApi';

interface PlansModalProps {
  open: boolean;
  billing: BillingStatus;
  onClose: () => void;
  onSignOut?: () => Promise<void> | void;
  forceOpen?: boolean;
  proEmailCampaign?: boolean;
}

type PlanId = 'go' | 'pro' | 'agency';
type CreditExhaustedDetail = {
  code?: 'DAILY_CREDIT_LIMIT' | 'MONTHLY_CREDIT_LIMIT' | string;
  access?: CreditAccessStatus | null;
};

function Feature({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 text-[11px] leading-[1.35] text-stone-400">
      <Check className="mt-[1px] h-3.5 w-3.5 shrink-0 text-[#FF6A26]" />
      <span>{children}</span>
    </div>
  );
}

function formatResetDate(value?: string | null) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat(getActiveLocale(), {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export default function PlansModal({ open, billing, onClose, onSignOut, forceOpen = false, proEmailCampaign = false }: PlansModalProps) {
  const [selectedPlan, setSelectedPlan] = useState<PlanId | null>(null);
  const [checkoutError, setCheckoutError] = useState('');
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [eventOpen, setEventOpen] = useState(false);
  const [creditExhausted, setCreditExhausted] = useState<CreditExhaustedDetail | null>(null);
  const [flashPromo, setFlashPromo] = useState<FlashPromoStatus | null>(null);

  useEffect(() => {
    const showPlans = () => {
      setCreditExhausted(null);
      setEventOpen(true);
    };
    const showCredits = (event: Event) => {
      const detail = (event as CustomEvent<CreditExhaustedDetail>).detail || {};
      setCreditExhausted(detail);
      setEventOpen(true);
    };

    window.addEventListener('scoutly-open-plans', showPlans);
    window.addEventListener('scoutly-credits-exhausted', showCredits);
    return () => {
      window.removeEventListener('scoutly-open-plans', showPlans);
      window.removeEventListener('scoutly-credits-exhausted', showCredits);
    };
  }, []);

  const visible = open || eventOpen;
  const isMonthlyExhausted = creditExhausted?.code === 'MONTHLY_CREDIT_LIMIT';
  const resetAt = useMemo(() => {
    if (!creditExhausted) return null;
    const value = isMonthlyExhausted
      ? creditExhausted.access?.monthlyResetsAt
      : creditExhausted.access?.resetsAt;
    return formatResetDate(value);
  }, [creditExhausted, isMonthlyExhausted]);

  useEffect(() => {
    if (visible) void trackBillingEvent('plans_view');
  }, [visible]);

  useEffect(() => {
    if (!visible || billing.plan !== 'free') {
      setFlashPromo(null);
      return;
    }
    let cancelled = false;
    fetchFlashPromoStatus()
      .then((promo) => { if (!cancelled) setFlashPromo(promo); })
      .catch((error) => {
        if (!cancelled) {
          setFlashPromo(null);
          console.warn('[Scoutly Plans] Flash Promo unavailable:', error);
        }
      });
    return () => { cancelled = true; };
  }, [visible, billing.plan]);

  if (!visible) return null;

  const close = () => {
    setEventOpen(false);
    setCreditExhausted(null);
    if (!forceOpen) onClose();
  };

  const isPaid = Boolean(billing.paidPlanId);
  const isActivePaid = isPaid && !billing.isExpired;
  const handleSelectPlan = async (plan: PlanId) => {
    if (isRedirecting) return;
    if (isActivePaid && billing.paidPlanId === plan) return;
    setSelectedPlan(plan);
    setCheckoutError('');
    setIsRedirecting(true);

    try {
      if (isPaid) {
        const portal = await createBillingPortalSession(plan);
        window.location.assign(portal.url);
        return;
      }
      localStorage.setItem('scoutly_pending_plan', plan);
      const checkout = plan === 'pro' && proEmailCampaign
        ? await createCheckoutSession(plan)
        : plan === 'pro' && flashPromo?.active
          ? await createFlashPromoCheckout()
          : await createCheckoutSession(plan);
      window.location.assign(checkout.url);
    } catch (error: any) {
      setCheckoutError(error?.message || 'Não foi possível abrir a cobrança.');
      setIsRedirecting(false);
    }
  };

  const buttonLabel = (plan: PlanId) => {
    if (isActivePaid && billing.paidPlanId === plan) return 'Plano atual';
    if (plan === 'pro' && !isPaid && proEmailCampaign) return 'Ativar Pro por R$ 9,99';
    if (plan === 'pro' && !isPaid && flashPromo?.active) return 'Ativar Pro com desconto';
    if (isRedirecting && selectedPlan === plan) return isPaid ? 'Abrindo portal…' : 'Abrindo checkout…';
    if (creditExhausted && !isPaid && plan === 'go') return 'Liberar 80 contatos';
    if (creditExhausted && !isPaid && plan === 'pro') return 'Prospectar sem limite';
    return isPaid ? 'Alterar plano' : `Escolher ${SCOUTLY_PLANS[plan].name}`;
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/72 p-3 backdrop-blur-[8px] pointer-events-auto">
      <div className="max-h-[calc(100dvh-24px)] w-full max-w-5xl overflow-y-auto rounded-[24px] border border-white/[0.09] bg-[#0b0e11] shadow-[0_30px_100px_rgba(0,0,0,0.64)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:overflow-hidden">
        <div className="flex items-start justify-between gap-4 border-b border-white/[0.08] bg-[#0b0e11]/98 px-5 py-4 backdrop-blur-2xl md:px-6">
          <div className="flex min-w-0 items-start gap-3.5">
            {creditExhausted ? (
              <img src="/credits-coin-3d.webp?v=2" alt="" width={44} height={44} className="mt-0 h-11 w-11 shrink-0 object-contain drop-shadow-[0_4px_10px_rgba(255,90,18,0.35)]" draggable={false} />
            ) : (
              <div className="mt-1 h-[3px] w-10 shrink-0 rounded-full bg-[#FF5A12]" />
            )}
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-white md:text-[22px]">
                {creditExhausted ? 'Você chegou ao limite do Free' : 'Transforme prospecção em rotina comercial'}
              </h2>
              {creditExhausted ? (
                <>
                  <p className="mt-1.5 max-w-2xl text-xs leading-relaxed text-stone-400">
                    {isMonthlyExhausted
                      ? 'Você já liberou os 3 contatos completos incluídos no Free neste mês. O Go libera 80 contatos por ciclo e o Pro remove o limite.'
                      : 'Seu limite gratuito foi atingido. Escolha um plano para continuar liberando contatos.'}
                  </p>
                  <div className="mt-2 inline-flex items-center gap-2 rounded-xl border border-[#FF5A12]/20 bg-[#FF5A12]/[0.08] px-2.5 py-1.5 text-[10px] font-medium text-[#FF9A6B]">
                    <Clock3 className="h-3.5 w-3.5" />
                    {resetAt
                      ? `Renovação em ${resetAt} no seu horário local.`
                      : isMonthlyExhausted
                        ? 'Sua franquia gratuita renova no início do próximo mês.'
                        : 'Consulte os planos para continuar prospectando agora.'}
                  </div>
                </>
              ) : (
                <p className="mt-1.5 max-w-2xl text-xs leading-relaxed text-stone-500">
                  Escolha a capacidade de prospecção que acompanha o seu ritmo comercial. Comece com 80 contatos no Go ou trabalhe sem limite no Pro.
                </p>
              )}
            </div>
          </div>

          {!forceOpen && (
            <button type="button" onClick={close} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-stone-500 hover:text-white" aria-label="Fechar planos">
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="px-5 py-4 md:px-6">
          <div className="mb-3 flex flex-col gap-1.5 rounded-2xl border border-white/[0.08] bg-[#111418] px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <span className="block text-[9px] font-medium uppercase tracking-wider text-stone-600">Seu plano atual</span>
              <span className="mt-0.5 block text-sm font-semibold text-white">{billing.planName}</span>
            </div>
            <span className="text-[10px] text-stone-500">
              {billing.plan === 'free' ? '3 contatos completos por mês' : 'Cobrança gerenciada pela Stripe'}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <article className="flex flex-col rounded-[20px] border border-white/[0.08] bg-[#111418] p-4">
              <div className="flex items-start justify-between gap-3">
                <div><span className="text-[9px] font-semibold uppercase tracking-[0.12em] text-stone-600">Começar</span><h3 className="mt-0.5 text-lg font-semibold text-white">Go</h3></div>
              </div>
              <div className="mt-3">
                <div><span className="text-[28px] font-semibold tracking-tight text-white">{formatBRL(SCOUTLY_PLANS.go.monthlyPrice)}</span><span className="ml-1 text-xs text-stone-600">/mês</span></div>
              </div>
              <div className="mt-3 flex-1 space-y-2">
                <Feature>80 contatos completos liberados por ciclo mensal</Feature>
                <Feature>10 conversas com a Scoutly AI por dia</Feature>
                <Feature>Mapa e busca de empresas na região</Feature>
                <Feature>Recomendações inteligentes</Feature>
                <Feature>Favoritos e pipeline comercial</Feature>
                <Feature>Dados completos de até 80 novos negócios por ciclo</Feature>
              </div>
              <button type="button" onClick={() => handleSelectPlan('go')} disabled={isRedirecting || (isActivePaid && billing.paidPlanId === 'go')} className="mt-4 w-full rounded-xl border border-white/[0.10] bg-white/[0.04] px-4 py-2.5 text-[11px] font-semibold text-stone-200 hover:bg-white/[0.07] disabled:opacity-50">
                {buttonLabel('go')}
              </button>
            </article>

            <article className="relative flex flex-col overflow-hidden rounded-[20px] border border-[#FF5A12]/45 bg-[#131517] p-4 shadow-[0_20px_60px_rgba(255,90,18,0.08)]">
              <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#FF5A12] to-transparent" />
              <div className="flex items-start justify-between gap-3"><div><span className="text-[9px] font-semibold uppercase tracking-[0.12em] text-[#FF7A3D]">Individual</span><h3 className="mt-0.5 text-lg font-semibold text-white">Pro</h3></div><span className="rounded-full border border-[#FF5A12]/20 bg-[#FF5A12]/[0.10] px-2 py-1 text-[8px] font-semibold text-[#FF7A3D]">{proEmailCampaign ? 'Oferta por e-mail' : flashPromo?.active ? 'Flash Promo' : 'Mais indicado'}</span></div>
              {proEmailCampaign ? (
                <div className="mt-3">
                  <div><span className="text-[28px] font-semibold tracking-tight text-white">{formatBRL(9.99)}</span><span className="ml-1 text-xs text-stone-500">no primeiro mês</span></div>
                  <p className="mt-1 text-[10px] leading-relaxed text-stone-400">Depois, {formatBRL(SCOUTLY_PLANS.pro.monthlyPrice)}/mês. Inclui 20 créditos extras após a confirmação do pagamento.</p>
                </div>
              ) : flashPromo?.active ? (
                <div className="mt-3">
                  <div><span className="text-[28px] font-semibold tracking-tight text-white">{formatBRL(flashPromo.offerPriceCents / 100)}</span><span className="ml-1 text-xs text-stone-500">no primeiro mês</span></div>
                  <p className="mt-1 text-[10px] leading-relaxed text-stone-400">Depois, {formatBRL(SCOUTLY_PLANS.pro.monthlyPrice)}/mês. Oferta de primeira compra por tempo limitado.</p>
                </div>
              ) : (
                <div className="mt-3"><span className="text-[28px] font-semibold tracking-tight text-white">{formatBRL(SCOUTLY_PLANS.pro.monthlyPrice)}</span><span className="ml-1 text-xs text-stone-600">/mês</span></div>
              )}
              <div className="mt-3 flex-1 space-y-2">
                <Feature>Prospecção sem limite de créditos</Feature>
                <Feature>Scoutly AI sem limite diário</Feature>
                <Feature>Recomendações inteligentes</Feature>
                <Feature>Tracking, PageSpeed e sinais digitais</Feature>
                <Feature>Mensagens de prospecção com IA</Feature>
                <Feature>Favoritos e pipeline comercial</Feature>
              </div>
              <button type="button" onClick={() => handleSelectPlan('pro')} disabled={isRedirecting || (isActivePaid && billing.paidPlanId === 'pro')} className="mt-4 w-full rounded-xl bg-[#FF5A12] px-4 py-2.5 text-[11px] font-semibold text-white hover:bg-[#ff6a27] disabled:opacity-50">
                {buttonLabel('pro')}
              </button>
            </article>

            <article className="flex flex-col rounded-[20px] border border-white/[0.08] bg-[#111418] p-4">
              <div><span className="text-[9px] font-semibold uppercase tracking-[0.12em] text-stone-600">Equipes</span><h3 className="mt-0.5 text-lg font-semibold text-white">Agency</h3></div>
              <div className="mt-3"><span className="text-[28px] font-semibold tracking-tight text-white">{formatBRL(SCOUTLY_PLANS.agency.monthlyPrice)}</span><span className="ml-1 text-xs text-stone-600">/mês</span></div>
              <div className="mt-3 flex-1 space-y-2">
                <Feature>Tudo do Pro</Feature>
                <Feature>5 usuários incluídos, com convite por e-mail</Feature>
                <Feature>Prospecção e IA sem os limites do Go</Feature>
                <Feature>Pipeline compartilhado ou individual, você escolhe</Feature>
                <Feature>Página Workspace com dados, insights e uso da equipe</Feature>
                <Feature>{formatBRL(SCOUTLY_PLANS.agency.additionalSeatPrice || 0)} por usuário adicional</Feature>
              </div>
              <button type="button" onClick={() => handleSelectPlan('agency')} disabled={isRedirecting || (isActivePaid && billing.paidPlanId === 'agency')} className="mt-4 w-full rounded-xl border border-white/[0.10] bg-white/[0.04] px-4 py-2.5 text-[11px] font-semibold text-stone-200 hover:border-[#FF5A12]/30 hover:bg-[#FF5A12]/[0.07] disabled:opacity-50">
                {buttonLabel('agency')}
              </button>
            </article>
          </div>

          {checkoutError && <div className="mt-3 rounded-xl border border-rose-500/20 bg-rose-500/[0.08] px-3 py-2.5 text-[10px] font-medium text-rose-300">{checkoutError}</div>}

          <div className="mt-3 flex flex-col items-center gap-1.5 border-t border-white/[0.06] pt-3">
            <p className="text-center text-[9px] text-stone-600">O Free inclui 3 contatos completos por mês, sem cartão. O Go inclui 80 contatos por ciclo; o Pro libera contatos sem limite. A cobrança é mensal e pode ser gerenciada pela Stripe.</p>
            {forceOpen && onSignOut && <button type="button" onClick={() => onSignOut()} className="text-[9px] font-medium text-stone-500 underline underline-offset-4 hover:text-white">Sair da conta</button>}
          </div>
        </div>
      </div>
    </div>
  );
}
