import { randomBytes } from 'node:crypto';
import { appDataRequest, dbValue } from './appDataService.js';
import { getSubscriptionAccess } from './subscriptionAccessService.js';
import { getUserProfile } from './userProfileService.js';
import { buildFacts, fetchImages, fetchWebsiteContext, generateCopy } from './demoSite/generate.js';
import { cleanLogo, sanitizeDemoData } from './demoSite/sanitize.js';
import { layoutFor, renderDemoSite } from '../shared/demoSite/render.js';
import { selectDemoPrefab, selectDemoStyle } from '../shared/demoSite/prefabs.js';
import { LAYOUT_IDS, STYLE_IDS, type DemoSiteData, type LayoutId, type StyleId } from '../shared/demoSite/types.js';

type Plan = 'free' | 'go' | 'pro' | 'agency';
const MONTHLY_LIMIT: Record<Plan, number> = { free: 1, go: 10, pro: 40, agency: 150 };
const PLAN_LABEL: Record<Plan, string> = { free: 'Free', go: 'Go', pro: 'Pro', agency: 'Agência' };

interface DemoSiteRow {
  id: string;
  slug: string;
  user_uid: string;
  business_id: string;
  business_name: string;
  style: StyleId;
  data: DemoSiteData;
  draft: DemoSiteData | null;
  draft_updated_at: string | null;
  published_at: string | null;
  views: number;
  last_viewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DemoSiteSummary {
  slug: string;
  path: string;
  style: StyleId;
  layout: LayoutId;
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

function httpError(message: string, statusCode: number, code: string): never {
  throw Object.assign(new Error(message), { statusCode, code });
}

const normalizePlan = (value: string): Plan => (value === 'go' || value === 'pro' || value === 'agency' ? value : 'free');

function slugify(value: string) {
  const base = value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 38);
  return base || 'negocio';
}

// Names that must never become a site address (they could be mistaken for the product itself
// or become a subdomain later): the app's own paths and common infrastructure names.
const RESERVED_SLUGS = new Set([
  'www', 'app', 'api', 'login', 'admin', 'dashboard', 'suporte', 'support', 'ajuda', 'help', 'blog', 'demo', 'demos',
  'editor', 'mail', 'email', 'ftp', 'status', 'static', 'assets', 'cdn', 'internal', 'scoutly', 'pipeline', 'favoritos',
  'configuracoes', 'precos', 'planos', 'termos', 'privacidade', 'sites', 'site', 'preview', 'billing', 'checkout',
]);

function baseSlug(name: string) {
  let base = slugify(name);
  if (base.length < 3) base = `${base}-site`;
  if (RESERVED_SLUGS.has(base)) base = `${base}-site`;
  return base.slice(0, 40).replace(/-+$/g, '');
}

/** Clean, readable address: "clinica-master", then "clinica-master-2", "-3"... Falls back to a random suffix. */
async function uniqueSlug(name: string) {
  const base = baseSlug(name);
  const candidates = [base, ...Array.from({ length: 9 }, (_, i) => `${base}-${i + 2}`)];
  try {
    const taken = await appDataRequest<Array<{ slug: string }>>(
      `demo_sites?slug=in.(${candidates.map((slug) => dbValue(slug)).join(',')})&select=slug`,
    );
    const used = new Set(taken.map((row) => row.slug));
    const free = candidates.find((slug) => !used.has(slug));
    if (free) return free;
  } catch (error) {
    throw migrationError(error);
  }
  return `${base}-${randomBytes(3).toString('hex')}`;
}

function summary(row: DemoSiteRow): DemoSiteSummary {
  return {
    slug: row.slug,
    path: `/demo/${row.slug}`,
    style: row.style,
    layout: layoutFor(row.data),
    businessName: row.business_name,
    views: row.views || 0,
    lastViewedAt: row.last_viewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hasPhotos: Boolean(row.data?.images?.hero),
    photoNote: row.data?.images?.note || null,
    unpublished: Boolean(row.draft),
    publishedAt: row.published_at,
    hasLogo: Boolean((row.draft || row.data)?.logo),
  };
}

function migrationError(error: any) {
  if (/demo_sites|PGRST205|42P01/i.test(String(error?.message || ''))) {
    return Object.assign(
      new Error('Os sites de demonstração ainda não foram ativados neste ambiente (falta aplicar a migration 015).'),
      { statusCode: 503, code: 'DEMO_MIGRATION_PENDING' },
    );
  }
  return error;
}

async function findByBusiness(userUid: string, businessId: string) {
  try {
    const rows = await appDataRequest<DemoSiteRow[]>(
      `demo_sites?user_uid=eq.${dbValue(userUid)}&business_id=eq.${dbValue(businessId)}&select=*&limit=1`,
    );
    return rows[0] || null;
  } catch (error) {
    throw migrationError(error);
  }
}

async function monthlyCount(userUid: string) {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const rows = await appDataRequest<Array<{ id: string }>>(
    `demo_sites?user_uid=eq.${dbValue(userUid)}&created_at=gte.${dbValue(start)}&select=id`,
  );
  return rows.length;
}

export async function getDemoSiteForBusiness(userUid: string, businessId: string) {
  const row = await findByBusiness(userUid, businessId);
  const access = await getSubscriptionAccess(userUid);
  const plan = normalizePlan(String(access.plan || 'free'));
  let used = 0;
  try { used = await monthlyCount(userUid); } catch { /* table missing is reported by findByBusiness */ }
  return {
    site: row ? summary(row) : null,
    quota: { plan: PLAN_LABEL[plan], limit: MONTHLY_LIMIT[plan], used },
  };
}

export async function createOrRegenerateDemoSite(userUid: string, input: any) {
  const businessId = String(input?.business?.id || '').trim();
  if (!businessId) httpError('Empresa não identificada.', 400, 'DEMO_INVALID');

  const existing = await findByBusiness(userUid, businessId);
  const access = await getSubscriptionAccess(userUid);
  const plan = normalizePlan(String(access.plan || 'free'));
  if (!existing) {
    const used = await monthlyCount(userUid);
    if (used >= MONTHLY_LIMIT[plan]) {
      httpError(
        plan === 'free'
          ? 'O plano Free inclui 1 site de demonstração por mês. Faça upgrade para criar mais.'
          : `Você atingiu o limite de ${MONTHLY_LIMIT[plan]} sites de demonstração deste mês no plano ${PLAN_LABEL[plan]}.`,
        402, 'DEMO_LIMIT_REACHED',
      );
    }
  }

  const facts = buildFacts(input.business);
  // Use the business's public official website as a source when one is available.
  // Failure to read it is non-blocking; the generator falls back to verified listing facts.
  const websiteContext = facts.website ? await fetchWebsiteContext(facts.website) : null;
  const profile = await getUserProfile(userUid, false).catch(() => null);
  const brand = {
    name: profile?.brand?.name || profile?.outreach?.companyName || profile?.outreach?.senderName || '',
    contactPhone: profile?.brand?.contactPhone || '',
    contactEmail: profile?.brand?.contactEmail || '',
    contactWebsite: profile?.brand?.contactWebsite || '',
  };

  const variation = existing ? Math.min(9, Number(input?.variation || 1)) : 0;
  const requestedStyle = (STYLE_IDS as readonly string[]).includes(input?.style) ? input.style as StyleId : null;
  const prefab = selectDemoPrefab(facts.category, facts.name, variation, existing ? layoutFor(existing.data) : undefined);
  const style = requestedStyle || existing?.style || selectDemoStyle(facts.category, facts.name, variation);
  const copy = await generateCopy(facts, brand, {
    variation,
    style,
    layout: prefab.layout,
    websiteContext,
  });
  // Persist the blueprint selected by the generator so the renderer uses that exact composition.
  copy.layout = prefab.layout;
  const images = await fetchImages(copy, facts, variation);
  const data: DemoSiteData = { business: facts, copy, images, brand, generatedAt: new Date().toISOString(), logo: existing?.draft?.logo ?? existing?.data?.logo ?? null };

  const payload = {
    user_uid: userUid,
    business_id: businessId,
    business_name: facts.name,
    style: copy.style || selectDemoStyle(facts.category, facts.name, variation),
    data,
    // A new version replaces unpublished edits.
    draft: null,
    draft_updated_at: null,
    published_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  try {
    if (existing) {
      const rows = await appDataRequest<DemoSiteRow[]>(`demo_sites?id=eq.${dbValue(existing.id)}&select=*`, {
        method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(payload),
      });
      return summary(rows[0]);
    }
    const insert = (slug: string) => appDataRequest<DemoSiteRow[]>('demo_sites?select=*', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ ...payload, slug }),
    });
    let rows: DemoSiteRow[];
    try {
      rows = await insert(await uniqueSlug(facts.name));
    } catch (error: any) {
      // Two people picked the same free name at once: the unique constraint wins, retry with a random suffix.
      if (!/23505|duplicate key/i.test(String(error?.message || ''))) throw error;
      rows = await insert(`${baseSlug(facts.name)}-${randomBytes(3).toString('hex')}`);
    }
    return summary(rows[0]);
  } catch (error) {
    throw migrationError(error);
  }
}

export async function changeDemoSiteStyle(userUid: string, businessId: string, change: { style?: string; layout?: string; variant?: number }) {
  const row = await findByBusiness(userUid, businessId);
  if (!row) httpError('Site não encontrado.', 404, 'DEMO_NOT_FOUND');
  const style = change.style && (STYLE_IDS as readonly string[]).includes(change.style) ? change.style as StyleId : row.style;
  const layout = change.layout && (LAYOUT_IDS as readonly string[]).includes(change.layout) ? change.layout as LayoutId : layoutFor(row.data);
  if (change.style && style !== change.style) httpError('Estilo inválido.', 400, 'DEMO_INVALID');
  const variant = change.variant === 1 ? 1 : change.variant === 0 ? 0 : row.data.copy.variant;
  const apply = (source: DemoSiteData): DemoSiteData => ({ ...source, copy: { ...source.copy, style, layout, variant } });
  const rows = await appDataRequest<DemoSiteRow[]>(`demo_sites?id=eq.${dbValue(row.id)}&select=*`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      style, data: apply(row.data), ...(row.draft ? { draft: apply(row.draft) } : {}), updated_at: new Date().toISOString(),
    }),
  });
  return summary(rows[0]);
}

export async function deleteDemoSite(userUid: string, businessId: string) {
  await appDataRequest(`demo_sites?user_uid=eq.${dbValue(userUid)}&business_id=eq.${dbValue(businessId)}`, {
    method: 'DELETE', headers: { Prefer: 'return=minimal' },
  });
}

/** Public: HTML for /demo/<slug>. Returns null when unknown. */
export async function renderPublicDemoSite(slug: string, options: { countView: boolean }) {
  if (!/^[a-z0-9-]{3,80}$/.test(slug)) return null;
  let row: DemoSiteRow | undefined;
  try {
    const rows = await appDataRequest<DemoSiteRow[]>(`demo_sites?slug=eq.${dbValue(slug)}&select=*&limit=1`);
    row = rows[0];
  } catch {
    return null;
  }
  if (!row) return null;
  if (options.countView) {
    // Best effort, not atomic: the number is a hint ("o lead abriu"), not an audit trail.
    void appDataRequest(`demo_sites?id=eq.${dbValue(row.id)}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ views: (row.views || 0) + 1, last_viewed_at: new Date().toISOString() }),
    }).catch(() => undefined);
  }
  return renderDemoSite(row.data, row.style, { preview: !options.countView });
}

// ---------------------------------------------------------------------------
// Editor: drafts live in the cloud, "publish" copies the draft to the public version
// ---------------------------------------------------------------------------

async function requireRow(userUid: string, businessId: string) {
  const row = await findByBusiness(userUid, businessId);
  if (!row) httpError('Site não encontrado.', 404, 'DEMO_NOT_FOUND');
  return row;
}

export async function getDemoDraft(userUid: string, businessId: string) {
  const row = await requireRow(userUid, businessId);
  return { site: summary(row), data: row.draft || row.data, draftSavedAt: row.draft_updated_at };
}

export async function saveDemoDraft(userUid: string, businessId: string, input: unknown) {
  const row = await requireRow(userUid, businessId);
  const clean = sanitizeDemoData(input, row.draft || row.data);
  const now = new Date().toISOString();
  const rows = await appDataRequest<DemoSiteRow[]>(`demo_sites?id=eq.${dbValue(row.id)}&select=*`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ draft: clean, draft_updated_at: now }),
  });
  return { site: summary(rows[0]), savedAt: now };
}

export async function publishDemoDraft(userUid: string, businessId: string) {
  const row = await requireRow(userUid, businessId);
  if (!row.draft) return { site: summary(row), publishedAt: row.published_at };
  const now = new Date().toISOString();
  const rows = await appDataRequest<DemoSiteRow[]>(`demo_sites?id=eq.${dbValue(row.id)}&select=*`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      data: row.draft, style: row.draft.copy?.style || row.style, draft: null, draft_updated_at: null, published_at: now, updated_at: now,
    }),
  });
  return { site: summary(rows[0]), publishedAt: now };
}

export async function discardDemoDraft(userUid: string, businessId: string) {
  const row = await requireRow(userUid, businessId);
  const rows = await appDataRequest<DemoSiteRow[]>(`demo_sites?id=eq.${dbValue(row.id)}&select=*`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ draft: null, draft_updated_at: null }),
  });
  return { site: summary(rows[0]), data: rows[0].data };
}

/** Logo upload from the card: applies to the live page and to any open draft. */
export async function setDemoLogo(userUid: string, businessId: string, logoInput: unknown) {
  const row = await requireRow(userUid, businessId);
  const logo = cleanLogo(logoInput);
  const rows = await appDataRequest<DemoSiteRow[]>(`demo_sites?id=eq.${dbValue(row.id)}&select=*`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      data: { ...row.data, logo },
      ...(row.draft ? { draft: { ...row.draft, logo } } : {}),
      updated_at: new Date().toISOString(),
    }),
  });
  return { site: summary(rows[0]) };
}

// ---------------------------------------------------------------------------
// Site address (slug) chosen by the owner
// ---------------------------------------------------------------------------

export function normalizeSlugInput(value: unknown) {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
    .replace(/[\s_.]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
}

export async function checkDemoSlug(userUid: string, businessId: string, input: unknown) {
  const slug = normalizeSlugInput(input);
  if (slug.length < 3) return { slug, available: false, reason: 'O endereço precisa ter pelo menos 3 letras ou números.' };
  if (RESERVED_SLUGS.has(slug)) return { slug, available: false, reason: 'Este nome é reservado. Escolha outro.' };
  const row = await requireRow(userUid, businessId);
  if (row.slug === slug) return { slug, available: true, current: true };
  let taken: Array<{ id: string }> = [];
  try {
    taken = await appDataRequest<Array<{ id: string }>>(`demo_sites?slug=eq.${dbValue(slug)}&select=id&limit=1`);
  } catch (error) { throw migrationError(error); }
  if (!taken.length) return { slug, available: true };
  const alternatives = Array.from({ length: 6 }, (_, i) => `${slug.slice(0, 37)}-${i + 2}`);
  const used = await appDataRequest<Array<{ slug: string }>>(
    `demo_sites?slug=in.(${alternatives.map((item) => dbValue(item)).join(',')})&select=slug`,
  ).catch(() => []);
  const usedSet = new Set(used.map((item) => item.slug));
  return { slug, available: false, reason: 'Este endereço já está em uso.', suggestion: alternatives.find((item) => !usedSet.has(item)) };
}

export async function renameDemoSite(userUid: string, businessId: string, input: unknown) {
  const check = await checkDemoSlug(userUid, businessId, input);
  if (!check.available) httpError(check.reason || 'Endereço indisponível.', 409, 'DEMO_INVALID');
  const row = await requireRow(userUid, businessId);
  if (row.slug === check.slug) return { site: summary(row) };
  try {
    const rows = await appDataRequest<DemoSiteRow[]>(`demo_sites?id=eq.${dbValue(row.id)}&select=*`, {
      method: 'PATCH', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ slug: check.slug, updated_at: new Date().toISOString() }),
    });
    return { site: summary(rows[0]) };
  } catch (error: any) {
    if (/23505|duplicate key/i.test(String(error?.message || ''))) httpError('Este endereço acabou de ser usado por outro site.', 409, 'DEMO_INVALID');
    throw error;
  }
}
