import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Lock, Mail, MapPin, Phone, Star, X } from 'lucide-react';
import { Business } from '../types';
import BusinessSidePanelBase from './BusinessSidePanelBase';
import { fetchAccessStatus, getGoogleBusinessLink, unlockBusinessContact, verifyBusinessWithGoogleMaps } from '../services/api';
import { isBusinessUnlockedInSession, markBusinessUnlockedInSession } from '../utils/businessUnlockSession';

interface BusinessSidePanelProps {
  business: Business;
  onClose: () => void;
  onToggleFavorite?: (business: Business) => void;
  onAddToPipeline?: (business: Business) => void;
  onAskAgentic?: (business: Business) => void;
}

type UnlockResult = Awaited<ReturnType<typeof unlockBusinessContact>>;
const inFlightUnlocks = new Map<string, Promise<UnlockResult>>();

function unlockOnce(business: any) {
  const key = String(business?.sealedContactToken || business?.id || '');
  const existing = inFlightUnlocks.get(key);
  if (existing) return existing;
  const request = unlockBusinessContact(business);
  inFlightUnlocks.set(key, request);
  void request.finally(() => window.setTimeout(() => inFlightUnlocks.delete(key), 1200));
  return request;
}

function openPlans() {
  window.dispatchEvent(new CustomEvent('scoutly-open-plans'));
}

function refreshAccess() {
  window.dispatchEvent(new CustomEvent('scoutly-access-updated'));
}

async function refreshAccessStatus() {
  try {
    const access = await fetchAccessStatus();
    window.dispatchEvent(new CustomEvent('scoutly-access-updated', { detail: access }));
    return access;
  } catch {
    refreshAccess();
    return null;
  }
}

async function showCreditsExhausted(code?: string) {
  const access = await refreshAccessStatus();
  window.dispatchEvent(new CustomEvent('scoutly-credits-exhausted', {
    detail: { code, access },
  }));
}

function LockedPanel({
  business,
  onClose,
  onToggleFavorite,
  message,
}: BusinessSidePanelProps & { message: string }) {
  const raw = business as any;
  const phone = business.phone && !String(business.phone).includes('•') ? business.phone : null;

  return (
    <aside className="fixed inset-y-0 right-0 z-[85] flex w-full max-w-[550px] flex-col border-l border-white/[0.08] bg-[#0d1013]/[0.98] text-white shadow-[-24px_0_70px_rgba(0,0,0,0.42)] backdrop-blur-2xl pointer-events-auto">
      <div className="flex items-start justify-between gap-4 border-b border-white/[0.08] px-5 py-5">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#FF6A26]">Negócio</p>
          <h2 className="mt-1 truncate text-lg font-semibold tracking-tight">{business.name}</h2>
          <p className="mt-1 text-xs text-stone-500">{business.category}</p>
        </div>
        <div className="flex gap-2">
          {onToggleFavorite && (
            <button
              type="button"
              onClick={() => onToggleFavorite(business)}
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-stone-400 hover:text-white"
              title="Favoritar"
            >
              <Star className={`h-4 w-4 ${business.isFavorite ? 'fill-[#FF5A12] text-[#FF5A12]' : ''}`} />
            </button>
          )}
          <button type="button" onClick={onClose} className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-stone-400 hover:text-white" aria-label="Fechar">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-5">
        <div className="rounded-2xl border border-[#FF5A12]/20 bg-[#FF5A12]/[0.06] p-4">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Lock className="h-4 w-4 text-[#FF6A26]" />
            Não foi possível abrir este negócio
          </div>
          <p className="mt-2 text-xs leading-relaxed text-stone-400">{message}</p>
        </div>

        <div className="mt-5 space-y-3">
          <div className="flex items-start gap-3 rounded-xl border border-white/[0.07] bg-white/[0.025] p-3.5">
            <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-stone-500" />
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wide text-stone-600">Endereço</p>
              <p className="mt-1 text-xs leading-relaxed text-stone-300">{business.address || 'Não informado'}</p>
            </div>
          </div>

          {phone && (
            <div className="flex w-full items-center gap-3 rounded-xl border border-white/[0.07] bg-white/[0.025] p-3.5 text-left">
              <Phone className="h-4 w-4 shrink-0 text-stone-500" />
              <div className="min-w-0 flex-1">
                <p className="text-[10px] uppercase tracking-wide text-stone-600">Telefone</p>
                <p className="mt-1 text-xs text-stone-300">{phone}</p>
              </div>
            </div>
          )}

          {raw.hasProtectedEmail && (
            <button type="button" onClick={openPlans} className="flex w-full items-center gap-3 rounded-xl border border-white/[0.07] bg-white/[0.025] p-3.5 text-left hover:border-[#FF5A12]/25">
              <Mail className="h-4 w-4 shrink-0 text-stone-500" />
              <div className="min-w-0 flex-1">
                <p className="text-[10px] uppercase tracking-wide text-stone-600">E-mail</p>
                <p className="mt-1 select-none text-xs text-stone-400 blur-[4px]">contato@empresa.com</p>
              </div>
              <div className="flex items-center gap-1.5 text-[10px] font-semibold text-[#FF6A26]"><Lock className="h-3.5 w-3.5" /> Pro</div>
            </button>
          )}
        </div>

        <div className="mt-5 flex gap-2">
          <a href={getGoogleBusinessLink(business)} target="_blank" rel="noreferrer" className="flex h-10 flex-1 items-center justify-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.035] text-[11px] font-semibold text-stone-300 hover:text-white">
            Ver no Google <ExternalLink className="h-3.5 w-3.5" />
          </a>
          <button type="button" onClick={openPlans} className="h-10 flex-1 rounded-xl bg-[#FF5A12] px-4 text-[11px] font-semibold text-white hover:bg-[#ff6a27]">
            Ver planos
          </button>
        </div>
      </div>
    </aside>
  );
}

export default function BusinessSidePanel(props: BusinessSidePanelProps) {
  const { business } = props;
  const [resolvedBusiness, setResolvedBusiness] = useState<Business>(business);
  const [status, setStatus] = useState<'unlocking' | 'ready' | 'locked'>('unlocking');
  const [message, setMessage] = useState('Não foi possível abrir este negócio agora. Tente novamente.');
  const attemptRef = useRef('');
  const googleVerifyRef = useRef('');

  useEffect(() => {
    const raw = business as any;
    setResolvedBusiness(business);

    if (!raw.contactLocked || (isBusinessUnlockedInSession(business.id) && !raw.emailLocked)) {
      setResolvedBusiness({ ...business, contactLocked: false } as Business);
      setStatus('ready');
      return;
    }

    if (!raw.sealedContactToken) {
      setMessage('Atualize a busca e tente abrir o negócio novamente.');
      setStatus('locked');
      return;
    }

    const attemptKey = `${business.id}:${raw.sealedContactToken}`;
    if (attemptRef.current === attemptKey) return;
    attemptRef.current = attemptKey;
    setStatus('unlocking');

    unlockOnce(raw)
      .then((result) => {
        markBusinessUnlockedInSession(business.id);
        const next = { ...business, ...result.business, contactLocked: false } as Business;
        setResolvedBusiness(next);
        setStatus('ready');
        window.dispatchEvent(new CustomEvent('scoutly-access-updated', { detail: result.access }));
      })
      .catch((error: any) => {
        const code = String(error?.code || '');

        // Free is allowed to inspect the business after consuming a credit, but
        // the paid email never leaves the server. Continue with the already-safe
        // business payload (phone/website/etc. visible, email masked).
        if (code === 'CONTACTS_REQUIRE_PAID_PLAN') {
          markBusinessUnlockedInSession(business.id);
          const next = {
            ...business,
            contactLocked: false,
            sealedContactToken: null,
          } as Business;
          setResolvedBusiness(next);
          setStatus('ready');
          void refreshAccessStatus();
          return;
        }

        if (code === 'DAILY_CREDIT_LIMIT' || code === 'MONTHLY_CREDIT_LIMIT') {
          props.onClose();
          void showCreditsExhausted(code);
          return;
        }

        refreshAccess();
        setMessage('Não foi possível abrir este negócio agora. Atualize a busca e tente novamente.');
        setStatus('locked');
      });
  }, [business]);

  useEffect(() => {
    if (status !== 'ready' || !resolvedBusiness?.id) return;
    const businessId = resolvedBusiness.id;
    if (googleVerifyRef.current === businessId) return;
    googleVerifyRef.current = businessId;

    const snapshot = resolvedBusiness;
    setResolvedBusiness((current) => current.id === businessId
      ? {
          ...current,
          googleMapsVerification: { status: 'checking', checkedAt: new Date().toISOString() },
        }
      : current);

    verifyBusinessWithGoogleMaps(snapshot)
      .then((result) => {
        if (!result.available) {
          setResolvedBusiness((current) => {
            if (current.id !== businessId) return current;
            const { googleMapsVerification, ...rest } = current as any;
            return rest as Business;
          });
          return;
        }

        const verification = result.verification;
        if (result.status === 'completed' && verification) {
          setResolvedBusiness((current) => {
            if (current.id !== businessId) return current;
            const googleBusiness = verification.business;
            const isStrongMatch = verification.label === 'confirmed' || verification.label === 'probable';

            return {
              ...current,
              website: current.website || (isStrongMatch ? googleBusiness?.website || null : null),
              websites: Array.from(new Set([
                ...(current.websites || []),
                ...(isStrongMatch && googleBusiness?.website ? [googleBusiness.website] : []),
              ].filter(Boolean))),
              phone: current.phone || (isStrongMatch ? googleBusiness?.phone || null : null),
              phones: Array.from(new Set([
                ...(current.phones || []),
                ...(isStrongMatch ? googleBusiness?.phones || [] : []),
              ].filter(Boolean))),
              socials: Array.from(new Set([
                ...(current.socials || []),
                ...(isStrongMatch ? googleBusiness?.socials || [] : []),
              ].filter(Boolean))),
              confidence: verification.label === 'confirmed'
                ? Math.max(current.confidence || 0, 0.96)
                : verification.label === 'probable'
                  ? Math.max(current.confidence || 0, 0.88)
                  : current.confidence,
              googleMapsUrl: googleBusiness?.googleMapsUrl || current.googleMapsUrl || null,
              googlePlaceId: googleBusiness?.googlePlaceId || current.googlePlaceId || null,
              googleKgmid: googleBusiness?.googleKgmid || current.googleKgmid || null,
              rating: googleBusiness?.rating ?? current.rating ?? null,
              reviewCount: googleBusiness?.reviewCount ?? current.reviewCount ?? null,
              owner: googleBusiness?.owner || current.owner || null,
              canClaim: googleBusiness?.canClaim ?? current.canClaim,
              isSpendingOnAds: googleBusiness?.isSpendingOnAds ?? current.isSpendingOnAds,
              featuredImage: googleBusiness?.featuredImage || current.featuredImage || null,
              priceRange: googleBusiness?.priceRange || current.priceRange || null,
              googleStatus: googleBusiness?.googleStatus || current.googleStatus || null,
              googleMapsVerification: {
                status: verification.label,
                confidence: verification.confidence,
                matchedFields: verification.matchedFields,
                distanceMeters: verification.distanceMeters,
                checkedAt: new Date().toISOString(),
              },
              // Never import the Omkar record's e-mail lock/token into this business.
              email: current.email,
              emails: current.emails,
              emailLocked: current.emailLocked,
              sealedContactToken: current.sealedContactToken,
              contactLocked: false,
            } as Business;
          });
          return;
        }

        if (['failed', 'aborted'].includes(result.status)) {
          setResolvedBusiness((current) => current.id === businessId
            ? {
                ...current,
                googleMapsVerification: { status: 'failed', checkedAt: new Date().toISOString() },
              }
            : current);
        }
      })
      .catch((error) => {
        console.warn('[Scoutly Google Maps Verification]:', error);
        setResolvedBusiness((current) => current.id === businessId
          ? {
              ...current,
              googleMapsVerification: { status: 'failed', checkedAt: new Date().toISOString() },
            }
          : current);
      });
  }, [status, resolvedBusiness.id]);

  if (status === 'ready') return <BusinessSidePanelBase {...props} business={resolvedBusiness} />;

  if (status === 'locked') {
    return <LockedPanel {...props} message={message} />;
  }

  return (
    <aside className="fixed inset-y-0 right-0 z-[85] flex w-full max-w-[550px] flex-col border-l border-white/[0.08] bg-[#0d1013]/[0.98] text-white shadow-[-24px_0_70px_rgba(0,0,0,0.42)] backdrop-blur-2xl pointer-events-auto">
      <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-5">
        <div className="min-w-0">
          <p className="truncate text-base font-semibold">{business.name}</p>
          <p className="mt-1 text-xs text-stone-500">{business.category}</p>
        </div>
        <button type="button" onClick={props.onClose} className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.08] text-stone-400" aria-label="Fechar"><X className="h-4 w-4" /></button>
      </div>
      <div className="flex flex-1 items-center justify-center px-6 text-center">
        <div>
          <img
            src="/scoutly-loading.gif"
            alt=""
            aria-hidden="true"
            className="mx-auto h-28 w-28 object-contain"
          />
          <p className="mt-2 text-sm font-medium text-stone-200">Abrindo negócio</p>
          <p className="mt-1 text-xs text-stone-500">1 crédito é usado para visualizar este negócio.</p>
        </div>
      </div>
    </aside>
  );
}
