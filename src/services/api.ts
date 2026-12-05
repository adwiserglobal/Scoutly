import type { BrandProfile, OutreachProfile, UserProfile } from '../lib/userProfile';
import { Business, BusinessJobs, PageSpeedData } from '../types';
import { translateCategory } from '../utils/categories';
import { auth } from '../lib/firebase';

async function readJsonResponse<T = any>(response: Response, fallbackMessage: string): Promise<T> {
  const raw = await response.text();
  if (!raw.trim()) throw new Error(fallbackMessage);
  try {
    return JSON.parse(raw) as T;
  } catch {
    const looksLikeHtml = /<\s*!doctype|<\s*html/i.test(raw);
    if (looksLikeHtml) {
      throw new Error('O serviço de dados respondeu de forma inválida. Mantivemos os dados já carregados e tentaremos atualizar novamente.');
    }
    throw new Error(fallbackMessage);
  }
}

export async function fetchPlacesFromOverture(
  west: number,
  south: number,
  east: number,
  north: number,
  limit: number = 5000,
  signal?: AbortSignal,
  zoom?: number
): Promise<{ places: Business[]; cached: boolean; durationMs: number }> {
  const params = new URLSearchParams({
    west: west.toFixed(6),
    south: south.toFixed(6),
    east: east.toFixed(6),
    north: north.toFixed(6),
    limit: limit.toString(),
  });
  if (zoom !== undefined) params.set('zoom', zoom.toString());

  const res = await fetch(`/api/places-fast?${params.toString()}`, {
    method: 'GET',
    signal,
    headers: { Accept: 'application/json' },
  });
  const data = await readJsonResponse<any>(res, 'Não foi possível atualizar os estabelecimentos desta área.');
  if (!res.ok) throw new Error(data?.error || 'Erro ao carregar dados do Overture Maps.');

  const places = (data.places || []).map((p: any) => ({
    ...p,
    category: translateCategory(p.category),
    coordinates: { lat: p.latitude, lng: p.longitude },
    leadStatus: 'NOVO' as const,
  }));

  return { places, cached: !!data.cached, durationMs: data.durationMs || 0 };
}

export async function enrichBusinessData(
  url: string | null,
  force = false,
  businessId?: string | null,
  businessContext?: Pick<Business, 'name' | 'address' | 'phone' | 'latitude' | 'longitude'> | null
) {
  const params = new URLSearchParams();
  if (url) params.set('url', url);
  if (force) params.set('force', '1');
  if (businessId) params.set('businessId', businessId);
  if (businessContext?.name) params.set('name', businessContext.name);
  if (businessContext?.address) params.set('address', businessContext.address);
  if (businessContext?.phone) params.set('phone', businessContext.phone);
  if (Number.isFinite(businessContext?.latitude)) params.set('lat', String(businessContext!.latitude));
  if (Number.isFinite(businessContext?.longitude)) params.set('lng', String(businessContext!.longitude));
  const res = await authenticatedFetch(`/api/enrich?${params.toString()}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const error: any = new Error(data.error || 'Erro ao enriquecer dados.');
    error.code = data.code;
    error.status = res.status;
    throw error;
  }
  const data = await res.json();
  void recordUsage('analyses');
  return data;
}

export async function fetchTrackingAudit(url: string) {
  const res = await fetch(`/api/tracking-audit?url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Erro ao auditar tracking do site.');
  }
  return res.json();
}

export async function checkBusinessSocials(url: string): Promise<{
  hasSocial: boolean;
  socials: string[];
  siteStatus: 'verified' | 'unreachable' | 'unknown';
  checkedAt?: string;
}> {
  const res = await fetch(`/api/enrich?__scoutly_handler=social-check&url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Erro ao verificar redes sociais.');
  }
  return res.json();
}

/** City and state of a business, from the CNPJ record or the address ("street, city, ST, postcode, CC"). */
export function placeOfBusiness(business: Pick<Business, 'municipio' | 'uf' | 'address'>): { city: string; region: string } {
  if (business.municipio) return { city: business.municipio, region: business.uf || '' };
  const parts = String(business.address || '').split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length && /^[A-Z]{2}$/.test(parts[parts.length - 1])) parts.pop(); // country code
  if (parts.length && /\d/.test(parts[parts.length - 1])) parts.pop(); // postcode
  const region = parts.length >= 3 && parts[parts.length - 1].length <= 40 ? parts.pop() || '' : '';
  const city = parts.length >= 2 ? parts[parts.length - 1] : '';
  return { city, region };
}

/** Hiring signals for a business. `aggregator` also asks Jooble (uses its daily quota; panel only). */
export async function fetchBusinessJobs(
  input: { name: string; website?: string | null; city?: string | null; region?: string | null },
  options: { aggregator?: boolean; signal?: AbortSignal } = {},
): Promise<BusinessJobs> {
  const params = new URLSearchParams({ name: input.name });
  if (input.website) params.set('url', input.website);
  if (input.city) params.set('city', input.city);
  if (input.region) params.set('region', input.region);
  if (options.aggregator) params.set('aggregator', '1');
  const res = await authenticatedFetch(`/api/jobs?${params.toString()}`, {
    headers: { Accept: 'application/json' },
    signal: options.signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || 'Não foi possível buscar as vagas.');
  return {
    status: data.status || 'none',
    jobsCount: Array.isArray(data.jobs) ? data.jobs.length : 0,
    careersUrl: data.careersUrl || null,
    jobs: Array.isArray(data.jobs) ? data.jobs : [],
    sources: Array.isArray(data.sources) ? data.sources : [],
    checkedAt: data.checkedAt || new Date().toISOString(),
    aggregatorAvailable: Boolean(data.aggregatorAvailable),
  };
}

async function authenticatedFetch(input: RequestInfo | URL, init: RequestInit = {}) {
  const token = await auth.currentUser?.getIdToken();
  if (!token) throw new Error('Usuário não autenticado');
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(input, { ...init, headers });
}

async function appDataAction(action: string, payload: Record<string, unknown> = {}) {
  return authenticatedFetch('/api/leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
  });
}

export interface CreditAccessStatus {
  plan: 'free' | 'go' | 'pro' | 'agency';
  isFree: boolean;
  isUnlimited: boolean;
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
}

export interface UserUserData {
  leads: Record<string, { status: any; notes: string; business?: Business | null }>;
  favorites: Record<string, boolean>;
  favoriteBusinesses?: Business[];
  favoriteTimes?: Record<string, string>;
  settings?: { auto_enrich?: boolean; results_batch_size?: number };
  recommendationEvents?: any[];
  recentBusinesses?: any[];
  route?: { exists: boolean; stops: any[] };
  subscription?: any;
  usage?: any;
  access?: CreditAccessStatus;
  user?: any;
  workspaceId?: string;
}

export async function fetchUserLeads(): Promise<UserUserData> {
  try {
    const res = await authenticatedFetch('/api/leads');
    if (!res.ok) return { leads: {}, favorites: {} };
    return await readJsonResponse<UserUserData>(res, 'Não foi possível carregar os dados salvos da conta.');
  } catch (err) {
    console.warn('[API] Error fetching saved user data:', err);
    return { leads: {}, favorites: {} };
  }
}

export async function fetchAccessStatus(): Promise<CreditAccessStatus> {
  const res = await authenticatedFetch('/api/leads?view=access', { headers: { Accept: 'application/json' } });
  const data = await readJsonResponse<any>(res, 'Não foi possível carregar seus créditos.');
  if (!res.ok || !data?.access) throw new Error(data?.error || 'Não foi possível carregar seus créditos.');
  return data.access as CreditAccessStatus;
}

export async function unlockBusinessContact(business: any): Promise<{ business: any; access: CreditAccessStatus }> {
  const res = await appDataAction('unlock-business', {
    businessId: business?.id,
    sealedContactToken: business?.sealedContactToken,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error: any = new Error(data?.error || 'Não foi possível liberar os dados deste negócio.');
    error.code = data?.code;
    error.status = res.status;
    throw error;
  }
  return { business: data.business, access: data.access };
}

export async function trackBillingEvent(
  eventName: 'plans_view' | 'checkout_cancelled',
  plan?: string | null,
): Promise<void> {
  try {
    const response = await appDataAction('billing-event', { eventName, plan });
    if (!response.ok) throw new Error('Não foi possível registrar o evento de cobrança.');
  } catch (error) {
    // Analytics are best-effort and must not block the product or checkout.
    console.warn('[Scoutly Billing] Could not track event:', error);
  }
}

export async function saveUserLead(
  businessId: string,
  status?: string,
  notes?: string,
  isFavorite?: boolean,
  business?: Business
) {
  try {
    if (status !== undefined || notes !== undefined) {
      const res = await appDataAction('save-lead', { businessId, status: status || 'NOVO', notes: notes || '', business });
      if (!res.ok) return false;
    }
    if (isFavorite !== undefined) {
      const res = await appDataAction('favorite', { businessId, isFavorite, business });
      if (!res.ok) return false;
    }
    return true;
  } catch (err) {
    console.warn('[API] Error saving user lead:', err);
    return false;
  }
}

export async function startOmkarBusinessVerification(business: Business): Promise<{
  available: boolean;
  status: string;
  jobToken?: string;
  reason?: string;
}> {
  const res = await authenticatedFetch('/api/search?__scoutly_handler=omkar-maps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      mode: 'verify',
      business: {
        id: business.id,
        name: business.name,
        address: business.address,
        phone: business.phone || business.phones?.[0] || null,
        website: business.website || null,
        latitude: business.latitude,
        longitude: business.longitude,
      },
    }),
  });
  const data = await readJsonResponse<any>(res, 'Não foi possível iniciar a verificação no Google Maps.');
  if (!res.ok) {
    const error: any = new Error(data?.error || 'Falha ao iniciar a verificação no Google Maps.');
    error.code = data?.code;
    error.status = res.status;
    throw error;
  }
  return data;
}

export async function startOmkarMapsSearch(input: {
  query: string;
  regionName: string;
  latitude?: number | null;
  longitude?: number | null;
  maxResults?: number;
}): Promise<{ available: boolean; status: string; jobToken?: string; reason?: string }> {
  const res = await authenticatedFetch('/api/search?__scoutly_handler=omkar-maps', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await readJsonResponse<any>(res, 'Não foi possível iniciar a busca complementar no Google Maps.');
  if (!res.ok) {
    const error: any = new Error(data?.error || 'Falha ao iniciar a busca complementar.');
    error.code = data?.code;
    error.status = res.status;
    throw error;
  }
  return data;
}

export async function pollOmkarMapsSearch(jobToken: string): Promise<{
  available: boolean;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'aborted' | 'unknown' | 'unavailable';
  businesses: Business[];
  resultCount?: number;
  verification?: {
    matched: boolean;
    confidence: number;
    label: 'confirmed' | 'probable' | 'ambiguous' | 'not_found';
    matchedFields: string[];
    distanceMeters: number | null;
    business: Business | null;
  };
}> {
  const params = new URLSearchParams({ jobToken });
  const res = await authenticatedFetch(`/api/search?__scoutly_handler=omkar-maps&${params.toString()}`, {
    headers: { Accept: 'application/json' },
  });
  const data = await readJsonResponse<any>(res, 'Não foi possível consultar a busca complementar no Google Maps.');
  if (!res.ok) {
    const error: any = new Error(data?.error || 'Falha ao consultar a busca complementar.');
    error.code = data?.code;
    error.status = res.status;
    throw error;
  }

  const businesses = Array.isArray(data?.businesses)
    ? data.businesses.map((item: any) => {
        const lat = Number(item.latitude ?? item.lat ?? item.coordinates?.lat);
        const lng = Number(item.longitude ?? item.lng ?? item.coordinates?.lng);
        return {
          ...item,
          latitude: lat,
          longitude: lng,
          coordinates: { lat, lng },
          websites: Array.isArray(item.websites) ? item.websites : item.website ? [item.website] : [],
          email: item.email || item.emails?.[0] || null,
          emails: Array.isArray(item.emails) ? item.emails : item.email ? [item.email] : [],
          phone: item.phone || item.phones?.[0] || null,
          phones: Array.isArray(item.phones) ? item.phones : item.phone ? [item.phone] : [],
          socials: Array.isArray(item.socials) ? item.socials : [],
          source: item.source || item.sources?.[0] || 'Google Maps',
          leadStatus: item.leadStatus || 'NOVO',
          confidence: typeof item.confidence === 'number' ? item.confidence : 0.9,
          address: item.address || '',
          category: item.category || item.basicCategory || 'Empresa Local',
          website: item.website || null,
          operatingStatus: item.operatingStatus || item.googleStatus || null,
        } as Business;
      }).filter((item: Business) => Number.isFinite(item.latitude) && Number.isFinite(item.longitude))
    : [];

  return {
    available: Boolean(data?.available),
    status: data?.status || 'unknown',
    businesses,
    resultCount: Number(data?.resultCount || businesses.length),
    verification: data?.verification
      ? {
          ...data.verification,
          business: businesses[0] || null,
        }
      : undefined,
  };
}

const omkarBusinessVerificationRequests = new Map<string, Promise<{
  available: boolean;
  status: string;
  verification?: {
    matched: boolean;
    confidence: number;
    label: 'confirmed' | 'probable' | 'ambiguous' | 'not_found';
    matchedFields: string[];
    distanceMeters: number | null;
    business: Business | null;
  };
}>>();

export function verifyBusinessWithGoogleMaps(business: Business) {
  const key = String(business.id || business.googlePlaceId || business.name);
  const existing = omkarBusinessVerificationRequests.get(key);
  if (existing) return existing;

  const request = (async () => {
    const started = await startOmkarBusinessVerification(business);
    if (!started.available || !started.jobToken) {
      return { available: false, status: started.status || 'unavailable' };
    }

    for (let attempt = 0; attempt < 18; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => window.setTimeout(resolve, 2200));
      }

      const polled = await pollOmkarMapsSearch(started.jobToken);
      if (polled.status === 'completed') {
        return {
          available: true,
          status: 'completed',
          verification: polled.verification,
        };
      }
      if (['failed', 'aborted', 'unavailable'].includes(polled.status)) {
        return { available: true, status: polled.status, verification: polled.verification };
      }
    }

    return { available: true, status: 'in_progress' };
  })();

  omkarBusinessVerificationRequests.set(key, request);
  void request.finally(() => {
    window.setTimeout(() => omkarBusinessVerificationRequests.delete(key), 5 * 60 * 1000);
  });
  return request;
}

export async function searchBusinessesByQuery(
  query: string,
  currentRegionName: string,
  bounds?: { west: number; south: number; east: number; north: number } | null,
  mode?: 'name',
  signal?: AbortSignal
) {
  const params = new URLSearchParams({ q: query, currentRegionName });
  if (mode) params.set('mode', mode);
  if (bounds) {
    params.set('west', String(bounds.west));
    params.set('south', String(bounds.south));
    params.set('east', String(bounds.east));
    params.set('north', String(bounds.north));
  }
  const res = await fetch(`/api/search?${params.toString()}`, { headers: { Accept: 'application/json' }, signal });
  const data = await readJsonResponse<any>(res, 'Não foi possível concluir a busca.');
  if (!res.ok) throw new Error(data?.error || 'Não foi possível concluir a busca.');

  const businesses = Array.isArray(data?.businesses)
    ? data.businesses.map((item: any) => {
        const lat = Number(item.latitude ?? item.lat ?? item.coordinates?.lat);
        const lng = Number(item.longitude ?? item.lng ?? item.coordinates?.lng);
        return {
          ...item,
          latitude: lat,
          longitude: lng,
          coordinates: { lat, lng },
          websites: Array.isArray(item.websites) ? item.websites : item.website ? [item.website] : [],
          email: item.email || item.emails?.[0] || null,
          emails: Array.isArray(item.emails) ? item.emails : item.email ? [item.email] : [],
          phone: item.phone || item.phones?.[0] || null,
          phones: Array.isArray(item.phones) ? item.phones : item.phone ? [item.phone] : [],
          socials: Array.isArray(item.socials) ? item.socials : [],
          operatingStatus: item.operatingStatus || null,
          source: item.source || item.sources?.[0] || 'Scoutly Search',
          leadStatus: item.leadStatus || 'NOVO',
          confidence: typeof item.confidence === 'number' ? item.confidence : 0.8,
          address: item.address || '',
          category: item.category || item.basicCategory || item.taxonomyPrimary || 'Serviços Gerais',
          website: item.website || null,
        };
      }).filter((item: any) => Number.isFinite(item.latitude) && Number.isFinite(item.longitude))
    : [];
  return { ...data, businesses };
}

export function getGoogleBusinessLink(
  business: Pick<Business, 'name' | 'address' | 'latitude' | 'longitude'>
): string {
  const name = String(business.name || '').trim();
  const address = String(business.address || '').trim();
  const query = [name, address].filter(Boolean).join(' ');
  const fallback = `${business.latitude},${business.longitude}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query || fallback)}`;
}

export function getGoogleRouteLink(
  businesses: Array<Pick<Business, 'name' | 'address' | 'latitude' | 'longitude'>>
): string | null {
  if (businesses.length === 0) return null;
  if (businesses.length === 1) return getGoogleBusinessLink(businesses[0]);
  const coordinate = (business: Pick<Business, 'latitude' | 'longitude'>) => `${business.latitude},${business.longitude}`;
  const destination = coordinate(businesses[businesses.length - 1]);
  const waypoints = businesses.slice(0, -1).map(coordinate).join('|');
  const params = new URLSearchParams({ api: '1', destination, travelmode: 'driving' });
  if (waypoints) params.set('waypoints', waypoints);
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

export function getWhatsAppLink(phoneOrUrl?: string | null): string | null {
  if (!phoneOrUrl) return null;
  const trimmed = phoneOrUrl.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    if (trimmed.includes('wa.me') || trimmed.includes('whatsapp.com')) return trimmed;
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 8) return null;
  if ((digits.length === 10 || digits.length === 11) && !digits.startsWith('55')) return `https://wa.me/55${digits}`;
  if (digits.length >= 10) return `https://wa.me/${digits}`;
  return `https://wa.me/55${digits}`;
}

export function getTrustIcon(confidence?: number): string {
  const val = typeof confidence === 'number' ? confidence : 0.8;
  if (val >= 0.85) return '/high_trust.png';
  if (val >= 0.70) return '/medium_trust.png';
  return '/low_trust.png';
}

export interface AIChatPayload {
  message: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  businesses: Business[];
  currentRegionName?: string;
  searchMode?: 'default' | 'deep';
}

export interface AIChatResult {
  text: string;
  matchedBusinessIds: string[];
  modelUsed?: string;
  access?: CreditAccessStatus;
  searchSummary?: {
    requestedCount: number;
    availableCount: number;
    matchingCount: number;
    shownCount: number;
    businessType: string;
    regionName: string;
    appliedFilters: string[];
    usedCurrentContext?: boolean;
  };
  suggestedAction?: { type: 'add_to_pipeline'; businessIds: string[] };
  newRegion?: { name: string; center: { lat: number; lng: number }; businesses?: Business[] };
}

export async function sendAIChatMessage(payload: AIChatPayload): Promise<AIChatResult> {
  const res = await authenticatedFetch('/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: payload.message,
      history: payload.history || [],
      businesses: payload.businesses.slice(0, 80).map((b) => ({
        id: b.id,
        name: b.name,
        category: b.category,
        address: b.address,
        lat: b.coordinates.lat,
        lng: b.coordinates.lng,
        website: b.website,
        phone: b.phone,
        phones: b.phones,
        socials: b.socials,
        leadStatus: b.leadStatus,
        confidence: b.confidence,
      })),
      currentRegionName: payload.currentRegionName,
      searchMode: payload.searchMode || 'default',
    }),
  });
  const data = await readJsonResponse<any>(res, 'A Scoutly AI recebeu uma resposta inválida do servidor.');
  if (!res.ok) {
    const error: any = new Error(data?.error || 'Erro ao comunicar com a IA');
    error.code = data?.code;
    error.status = res.status;
    throw error;
  }
  if (data?.access) window.dispatchEvent(new CustomEvent('scoutly-access-updated', { detail: data.access }));
  return data;
}

export async function fetchContextualSuggestions(recentSearches: string[], currentRegionName?: string): Promise<string[]> {
  try {
    const res = await authenticatedFetch('/api/ai/suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recentSearches, currentRegionName }),
    });
    if (!res.ok) return [];
    const data = await readJsonResponse<any>(res, 'Não foi possível carregar sugestões contextuais.');
    return Array.isArray(data?.suggestions) ? data.suggestions : [];
  } catch (err) {
    console.warn('[API] Error fetching contextual suggestions:', err);
    return [];
  }
}

export async function fetchPageSpeed(url: string): Promise<PageSpeedData> {
  const res = await fetch(`/api/pagespeed?url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Erro ao carregar métricas do PageSpeed.');
  }
  return res.json();
}

export interface GenerateMessageResult {
  message: string;
  source: 'gateway' | 'gemini' | 'openrouter';
  model?: string;
  variationIndex?: number;
  access?: CreditAccessStatus;
}

export async function generateMessage(
  business: any,
  options?: { variationIndex?: number; previousMessage?: string; channel?: 'email' | 'whatsapp' }
): Promise<GenerateMessageResult> {
  const res = await authenticatedFetch('/api/ai/generate-message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      business,
      channel: options?.channel || 'whatsapp',
      variationIndex: options?.variationIndex || 0,
      previousMessage: options?.previousMessage || '',
    }),
    signal: AbortSignal.timeout(62000),
  }).catch((error: any) => {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      const timeout: any = new Error('Nossa IA está com muita demanda neste momento. Tente gerar novamente em alguns instantes.');
      timeout.code = 'LLM_UNAVAILABLE';
      throw timeout;
    }
    throw error;
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error: any = new Error(data?.error || 'Falha ao gerar mensagem com a API');
    error.code = data?.code;
    error.status = res.status;
    throw error;
  }
  const result = {
    message: data.message || '',
    source: data.source || 'openrouter',
    model: data.model,
    variationIndex: data.variationIndex,
    access: data.access,
  } as GenerateMessageResult;
  if (result.access) window.dispatchEvent(new CustomEvent('scoutly-access-updated', { detail: result.access }));
  if (result.message) {
    void saveGeneratedMessage({
      businessId: business?.id,
      businessName: business?.name,
      message: result.message,
      source: result.source,
      model: result.model,
    });
  }
  return result;
}

export async function saveVisitRoute(stops: any[]) {
  try {
    const res = await appDataAction('save-route', { stops });
    return res.ok;
  } catch (error) {
    console.warn('[API] Error saving visit route:', error);
    return false;
  }
}

export async function saveRecommendationEvent(event: {
  eventType: 'search' | 'favorite_add' | 'favorite_remove' | 'pipeline_add' | 'pipeline_remove' | 'whatsapp_click';
  businessId?: string;
  category?: string;
  query?: string;
  location?: string;
  metadata?: Record<string, unknown>;
}) {
  try {
    const res = await appDataAction('recommendation-event', event);
    return res.ok;
  } catch (error) {
    console.warn('[API] Error saving recommendation event:', error);
    return false;
  }
}

export async function saveUserSettings(settings: { autoEnrich?: boolean; resultsBatchSize?: number }) {
  try {
    const res = await appDataAction('save-settings', settings);
    return res.ok;
  } catch (error) {
    console.warn('[API] Error saving user settings:', error);
    return false;
  }
}

export async function saveUserProfile(displayName: string) {
  try {
    const res = await appDataAction('update-profile', { displayName });
    return res.ok;
  } catch (error) {
    console.warn('[API] Error saving user profile:', error);
    return false;
  }
}

let profileCache: { profile: UserProfile; at: number } | null = null;
const PROFILE_CACHE_MS = 5 * 60 * 1000;

/** Commercial profile + report branding. Cached briefly so the PDF button stays fast. */
export async function fetchUserProfile(options: { force?: boolean } = {}): Promise<UserProfile> {
  if (!options.force && profileCache && Date.now() - profileCache.at < PROFILE_CACHE_MS) {
    return profileCache.profile;
  }
  const res = await appDataAction('get-profile');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || 'Não foi possível carregar o perfil.');
  profileCache = { profile: data as UserProfile, at: Date.now() };
  return profileCache.profile;
}

export async function saveCommercialProfile(input: {
  outreach?: OutreachProfile;
  brand?: BrandProfile;
  /** Pass a data URL to replace the logo, null to remove it, omit to keep it. */
  logo?: string | null;
}): Promise<UserProfile> {
  const res = await appDataAction('save-profile', input as Record<string, unknown>);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || 'Não foi possível salvar o perfil.');
  profileCache = { profile: data as UserProfile, at: Date.now() };
  return profileCache.profile;
}

export type FeedbackIssue = 'whatsapp' | 'site' | 'redes_sociais' | 'outros';

/** "Os dados estão atualizados?" vote on a business card. */
export async function submitBusinessFeedback(input: {
  business: Business;
  /** What the card was showing, to help the team find the wrong data. */
  displayed: { website?: string | null; phone?: string | null; whatsapp?: string | null; socials?: string[] };
  rating: 'up' | 'down';
  issues?: FeedbackIssue[];
}): Promise<boolean> {
  try {
    const { business } = input;
    const res = await appDataAction('business-feedback', {
      businessId: business.id,
      business: {
        name: business.name,
        category: business.category,
        address: business.address,
        source: business.source,
        confidence: business.confidence,
        googleMapsUrl: business.googleMapsUrl,
        googlePlaceId: business.googlePlaceId,
        latitude: business.latitude,
        longitude: business.longitude,
      },
      displayed: input.displayed,
      rating: input.rating,
      issues: input.issues || [],
    });
    return res.ok;
  } catch (error) {
    console.warn('[API] Error sending business feedback:', error);
    return false;
  }
}

export async function saveRecentBusiness(businessId: string, business?: Business) {
  try {
    const res = await appDataAction('recent-business', { businessId, business });
    return res.ok;
  } catch (error) {
    console.warn('[API] Error saving recent business:', error);
    return false;
  }
}

export async function recordUsage(counter: 'analyses' | 'ai_messages' | 'recommendation_refreshes') {
  try {
    const res = await appDataAction('usage', { counter });
    return res.ok;
  } catch {
    return false;
  }
}

export async function saveGeneratedMessage(data: {
  businessId?: string;
  businessName?: string;
  message: string;
  source?: string;
  model?: string;
}) {
  try {
    const res = await appDataAction('generated-message', data);
    return res.ok;
  } catch (error) {
    console.warn('[API] Error saving generated message:', error);
    return false;
  }
}

export async function createCheckoutSession(plan: 'go' | 'pro' | 'agency') {
  const res = await appDataAction('create-checkout', { plan });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.url) throw new Error(data?.error || 'Não foi possível abrir o checkout.');
  return { id: String(data.id || ''), url: String(data.url) };
}


export async function createGoPromoCheckoutSession() {
  const res = await appDataAction('create-go-promo-checkout');
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.url) throw new Error(data?.error || 'Não foi possível abrir a oferta do Scoutly Go.');
  return {
    id: String(data.id || ''),
    url: String(data.url),
    offerPriceCents: Number(data.offerPriceCents || 990),
    bonusCredits: Number(data.bonusCredits || 15),
    expiresAt: String(data.expiresAt || ''),
  };
}

export async function confirmCheckoutSession(sessionId: string) {
  const res = await appDataAction('confirm-checkout', { sessionId });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.subscription) throw new Error(data?.error || 'Não foi possível confirmar sua assinatura.');
  return data.subscription;
}

export async function createBillingPortalSession(plan?: 'go' | 'pro' | 'agency') {
  const res = await appDataAction('create-billing-portal', plan ? { plan } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.url) throw new Error(data?.error || 'Não foi possível abrir o portal de cobrança.');
  return { id: String(data.id || ''), url: String(data.url) };
}

export async function refreshSubscriptionFromStripe() {
  const res = await appDataAction('refresh-subscription');
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.subscription) throw new Error(data?.error || 'Não foi possível sincronizar sua assinatura.');
  return data.subscription;
}

// ---------------------------------------------------------------------------
// Demo websites ("Site em 1 clique")
// ---------------------------------------------------------------------------
export type DemoStyleId = 'clean' | 'warm' | 'bold' | 'elegant' | 'fresh' | 'noir';
export type DemoLayoutId = 'classic' | 'editorial' | 'immersive' | 'centered' | 'magazine' | 'bento' | 'clinic' | 'hospitality' | 'garage' | 'atelier' | 'nature' | 'property' | 'local';

export interface DemoSiteSummary {
  slug: string;
  path: string;
  style: DemoStyleId;
  layout: DemoLayoutId;
  businessName: string;
  views: number;
  lastViewedAt: string | null;
  createdAt: string;
  updatedAt: string;
  hasPhotos: boolean;
  photoNote: string | null;
  unpublished: boolean;
  publishedAt: string | null;
  hasLogo: boolean;
}

export interface DemoSiteState {
  site: DemoSiteSummary | null;
  quota: { plan: string; limit: number; used: number };
}

async function demoAction(action: string, payload: Record<string, unknown>, timeoutMs = 20000): Promise<DemoSiteState> {
  const res = await authenticatedFetch('/api/leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((error: any) => {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw Object.assign(new Error('A criação do site demorou mais que o esperado. Tente novamente em instantes.'), { code: 'LLM_UNAVAILABLE' });
    }
    throw error;
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error || 'Não foi possível concluir esta ação.'), { code: data?.code, detail: data?.detail, status: res.status });
  return data as DemoSiteState;
}

export const getDemoSite = (businessId: string) => demoAction('demo-site-get', { businessId });

export const createDemoSite = (business: Record<string, unknown>, options: { variation?: number; style?: DemoStyleId } = {}) =>
  demoAction('demo-site-create', { business, ...options }, 65000);

export const setDemoSiteStyle = (businessId: string, change: { style?: DemoStyleId; layout?: DemoLayoutId; variant?: 0 | 1 }) =>
  demoAction('demo-site-style', { businessId, ...change });

export async function deleteDemoSite(businessId: string) {
  await demoAction('demo-site-delete', { businessId });
}

// Demo site editor (drafts are saved to the cloud; "publish" makes them public)
export interface DemoDraftResponse {
  site: DemoSiteSummary;
  data: import('../../shared/demoSite/types').DemoSiteData;
  draftSavedAt: string | null;
}

async function demoRequest<T>(action: string, payload: Record<string, unknown>, timeoutMs = 25000): Promise<T> {
  const res = await authenticatedFetch('/api/leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error || 'Não foi possível concluir esta ação.'), { code: data?.code, status: res.status });
  return data as T;
}

export const getDemoDraft = (businessId: string) => demoRequest<DemoDraftResponse>('demo-site-draft-get', { businessId });
export const saveDemoDraft = (businessId: string, data: unknown) =>
  demoRequest<{ site: DemoSiteSummary; savedAt: string }>('demo-site-draft-save', { businessId, data }, 40000);
export const publishDemoDraft = (businessId: string) =>
  demoRequest<{ site: DemoSiteSummary; publishedAt: string | null }>('demo-site-publish', { businessId });
export const discardDemoDraft = (businessId: string) =>
  demoRequest<{ site: DemoSiteSummary; data: DemoDraftResponse['data'] }>('demo-site-discard', { businessId });
export const setDemoLogo = (businessId: string, logo: string | null) =>
  demoRequest<{ site: DemoSiteSummary }>('demo-site-logo', { businessId, logo }, 40000);

export interface DemoSlugCheck { slug: string; available: boolean; current?: boolean; reason?: string; suggestion?: string }
export const checkDemoSlug = (businessId: string, slug: string) => demoRequest<DemoSlugCheck>('demo-site-slug-check', { businessId, slug }, 10000);
export const renameDemoSite = (businessId: string, slug: string) => demoRequest<{ site: DemoSiteSummary }>('demo-site-rename', { businessId, slug });

// Flight mode usage (Free: 5 min/day)
export interface FlightStatus {
  plan: 'free' | 'go' | 'pro' | 'agency';
  unlimited: boolean;
  limitSeconds: number | null;
  usedSeconds: number;
  remainingSeconds: number | null;
}
export const getFlightStatus = () => demoRequest<FlightStatus>('flight-status', {}, 10000);
export const startFlightSession = () => demoRequest<FlightStatus>('flight-start', {}, 10000);
export const tickFlightSession = () => demoRequest<FlightStatus>('flight-tick', {}, 10000);

export interface ChestDeck {
  plan: 'free' | 'go' | 'pro' | 'agency';
  limit: number;
  used: number;
  remaining: number;
  cards: Array<Business & { reason?: string | null; reasons?: string[]; photo?: { src: string; credit: string; creditUrl: string } | null }>;
  resetsAt: string;
}

/** Today's chest cards. Pass the ranked candidates to fill the free slots of the day. */
export async function fetchChestDeck(candidates?: unknown[]): Promise<ChestDeck> {
  const res = await appDataAction(candidates ? 'chest-open' : 'chest-status', candidates ? { candidates } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !Array.isArray(data?.cards)) {
    const error: any = new Error(data?.error || 'Não foi possível abrir o baú agora.');
    error.code = data?.code;
    throw error;
  }
  return data as ChestDeck;
}

export interface SearchAlert {
  id: string;
  query: string;
  regionName: string | null;
  enabled: boolean;
  createdAt: string;
  lastCheckedAt: string | null;
  lastNotifiedAt: string | null;
  totalFound: number;
}

async function alertAction(action: string, payload: Record<string, unknown> = {}): Promise<{ alerts: SearchAlert[]; limit: number }> {
  const res = await appDataAction(action, payload);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !Array.isArray(data?.alerts)) {
    const error: any = new Error(data?.error || 'Não foi possível carregar os alertas.');
    error.code = data?.code;
    throw error;
  }
  return data;
}

export const fetchSearchAlerts = () => alertAction('alert-list');
export const createSearchAlert = (scope: { query: string; regionName: string; bbox: { west: number; south: number; east: number; north: number } }) =>
  alertAction('alert-create', scope);
export const toggleSearchAlert = (id: string, enabled: boolean) => alertAction('alert-toggle', { id, enabled });
export const deleteSearchAlert = (id: string) => alertAction('alert-delete', { id });

export interface NotificationPrefs {
  businessAlerts: boolean;
  productEmails: boolean;
}

async function notificationAction(action: string, payload: Record<string, unknown> = {}): Promise<NotificationPrefs> {
  const res = await appDataAction(action, payload);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || typeof data?.businessAlerts !== 'boolean') {
    const error: any = new Error(data?.error || 'Não foi possível carregar as notificações.');
    error.code = data?.code;
    throw error;
  }
  return data;
}

export const fetchNotificationPrefs = () => notificationAction('notification-prefs-get');
export const saveNotificationPrefs = (prefs: Partial<NotificationPrefs>) => notificationAction('notification-prefs-save', prefs);
