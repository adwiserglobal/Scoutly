import 'dotenv/config';
import duckdb from 'duckdb';

const FSQ_TOKEN = process.env.FSQ_OS_PLACES_TOKEN?.trim();
const SUPABASE_URL = process.env.SUPABASE_URL?.trim();
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!FSQ_TOKEN) {
  throw new Error('Configure FSQ_OS_PLACES_TOKEN no .env local antes de executar.');
}
if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  throw new Error('Configure SUPABASE_URL e SUPABASE_SECRET_KEY (ou SUPABASE_SERVICE_ROLE_KEY) antes de importar.');
}

// Primeiro piloto: Grande São Paulo. A região pode ser ampliada por argumentos
// depois que a cobertura e a qualidade do dataset forem verificadas.
const DEFAULT_BBOX = {
  west: -47.20,
  south: -24.20,
  east: -45.65,
  north: -23.15,
};

function readArg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const value = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Valor inválido para ${name}: ${value}`);
  return parsed;
}

const BBOX = {
  west: readArg('west', DEFAULT_BBOX.west),
  south: readArg('south', DEFAULT_BBOX.south),
  east: readArg('east', DEFAULT_BBOX.east),
  north: readArg('north', DEFAULT_BBOX.north),
};
const BATCH_SIZE = Math.max(100, Math.min(1000, Math.floor(readArg('batch', 500))));
const MAX_ROWS = Math.max(1, Math.min(500000, Math.floor(readArg('limit', 100000))));
const DRY_RUN = process.argv.includes('--dry-run');

if (BBOX.west >= BBOX.east || BBOX.south >= BBOX.north) {
  throw new Error('Bounding box inválida.');
}

const db = new duckdb.Database(':memory:');

function exec(sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    db.run(sql, (err) => err ? reject(err) : resolve());
  });
}

function all(sql: string): Promise<any[]> {
  return new Promise((resolve, reject) => {
    db.all(sql, (err, rows) => err ? reject(err) : resolve(rows || []));
  });
}

function cleanString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function normalizeSlug(value: string): string {
  return value.toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function mapCategory(labels: string[]): string {
  const haystack = labels.join(' ').toLowerCase();

  // Align common FSQ labels with the taxonomies already understood by Scoutly.
  const rules: Array<[RegExp, string]> = [
    [/\b(pharmacy|drugstore|drogaria)\b/, 'pharmacy'],
    [/\b(dental clinic|dentist|dentistry)\b/, 'dental_clinic'],
    [/\b(pizza|pizzeria)\b/, 'pizza_restaurant'],
    [/\b(restaurant|fast food|fried chicken|burger|sandwich|seafood|diner)\b/, 'restaurant'],
    [/\b(bakery|patisserie)\b/, 'bakery'],
    [/\b(gym|fitness center|fitness club)\b/, 'fitness_center'],
    [/\b(barber|barbershop)\b/, 'barber_shop'],
    [/\b(beauty salon|hair salon|hairdresser)\b/, 'beauty_salon'],
    [/\b(pet store|pet supply)\b/, 'pet_store'],
    [/\b(veterinarian|veterinary clinic)\b/, 'veterinary_clinic'],
    [/\b(supermarket|grocery store|grocery)\b/, 'grocery_store'],
    [/\b(real estate agency|real estate agent|real estate office)\b/, 'real_estate_agent'],
    [/\b(accountant|accounting firm|tax preparation)\b/, 'accounting_firm'],
    [/\b(law firm|attorney|lawyer)\b/, 'attorney_or_law_firm'],
    [/\b(marketing agency|advertising agency)\b/, 'marketing_agency'],
    [/\b(gas station|fuel station)\b/, 'gas_station'],
    [/\b(hotel|motel|inn|hostel)\b/, 'hotel'],
    [/\b(driving school)\b/, 'driving_school'],
    [/\b(school|college|university)\b/, 'school'],
    [/\b(medical laboratory|medical lab|diagnostic laboratory)\b/, 'medical_laboratory'],
    [/\b(optician|eyewear store|optical shop)\b/, 'eyewear_store'],
    [/\b(auto parts|automotive parts|car parts)\b/, 'auto_parts_store'],
    [/\b(auto repair|automotive repair|mechanic)\b/, 'auto_repair'],
    [/\b(car wash)\b/, 'car_wash'],
    [/\b(parking)\b/, 'parking'],
    [/\b(bank|credit union)\b/, 'bank'],
    [/\b(hospital)\b/, 'hospital'],
    [/\b(clinic|medical clinic|outpatient)\b/, 'medical_clinic'],
  ];

  for (const [pattern, value] of rules) {
    if (pattern.test(haystack)) return value;
  }

  const leaf = labels.length ? labels[labels.length - 1] : '';
  return leaf ? normalizeSlug(leaf) : 'foursquare_poi';
}

function buildSocials(row: any): string[] {
  const socials: string[] = [];
  const facebookId = cleanString(row.facebook_id);
  const instagram = cleanString(row.instagram)?.replace(/^@/, '');
  const twitter = cleanString(row.twitter)?.replace(/^@/, '');

  if (facebookId) socials.push(`https://www.facebook.com/${encodeURIComponent(facebookId)}`);
  if (instagram) socials.push(`https://www.instagram.com/${encodeURIComponent(instagram)}/`);
  if (twitter) socials.push(`https://x.com/${encodeURIComponent(twitter)}`);
  return socials;
}

function toScoutlyRow(row: any) {
  const id = cleanString(row.fsq_place_id);
  const name = cleanString(row.name);
  const latitude = Number(row.latitude);
  const longitude = Number(row.longitude);

  if (!id || !name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;

  const flags = Array.isArray(row.unresolved_flags)
    ? row.unresolved_flags.map((flag: unknown) => String(flag).toLowerCase())
    : [];
  if (flags.some((flag: string) => /deleted|duplicate|privatevenue|private_venue/.test(flag))) return null;

  const labels = Array.isArray(row.fsq_category_labels)
    ? row.fsq_category_labels.map((label: unknown) => String(label).trim()).filter(Boolean)
    : [];
  const leafCategory = labels.length ? labels[labels.length - 1] : null;
  const mappedCategory = mapCategory(labels);
  const address = [
    cleanString(row.address),
    cleanString(row.locality),
    cleanString(row.region),
    cleanString(row.postcode),
    'Brasil',
  ].filter(Boolean).join(', ');

  const websiteRaw = cleanString(row.website);
  const website = websiteRaw && !/^https?:\/\//i.test(websiteRaw)
    ? `https://${websiteRaw}`
    : websiteRaw;
  const phone = cleanString(row.tel);
  const email = cleanString(row.email);

  return {
    id: `fsq_${id}`,
    name,
    latitude,
    longitude,
    category: leafCategory || mappedCategory,
    basic_category: mappedCategory,
    taxonomy_primary: mappedCategory,
    confidence: 0.8,
    operating_status: null,
    website,
    websites: website ? [website] : [],
    email,
    emails: email ? [email] : [],
    phone,
    phones: phone ? [phone] : [],
    socials: buildSocials(row),
    address,
    source: 'Foursquare OS Places',
  };
}

async function upsert(rows: any[]) {
  if (!rows.length || DRY_RUN) return;
  const endpoint = `${SUPABASE_URL!.replace(/\/$/, '')}/rest/v1/scoutly_places?on_conflict=id`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SECRET_KEY!,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY!}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(rows),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    const details = await response.text().catch(() => '');
    throw new Error(`Supabase import failed (${response.status}): ${details.slice(0, 500)}`);
  }
}

function sqlString(value: string): string {
  return value.replace(/'/g, "''");
}

async function main() {
  const token = sqlString(FSQ_TOKEN!);

  console.log('[FSQ Import] Preparando DuckDB e catálogo Iceberg...');
  await exec('INSTALL httpfs; LOAD httpfs;');
  await exec('INSTALL iceberg; LOAD iceberg;');
  await exec(`CREATE SECRET fsq_portal (TYPE iceberg, TOKEN '${token}');`);
  await exec(`
    ATTACH 'places' AS places (
      TYPE iceberg,
      SECRET fsq_portal,
      ENDPOINT 'https://catalog.h3-hub.foursquare.com/iceberg',
      READ_ONLY
    );
  `);

  const countRows = await all(`
    SELECT COUNT(*) AS total
    FROM places.datasets.places_os
    WHERE country = 'BR'
      AND latitude IS NOT NULL
      AND longitude IS NOT NULL
      AND latitude BETWEEN ${BBOX.south} AND ${BBOX.north}
      AND longitude BETWEEN ${BBOX.west} AND ${BBOX.east}
      AND date_closed IS NULL
      AND name IS NOT NULL
      AND TRIM(name) <> '';
  `);
  const expected = Number(countRows[0]?.total || 0);
  console.log(`[FSQ Import] Registros elegíveis na área: ${expected.toLocaleString('pt-BR')}`);
  console.log(`[FSQ Import] Limite desta execução: ${MAX_ROWS.toLocaleString('pt-BR')}`);
  if (DRY_RUN) console.log('[FSQ Import] Modo dry-run: nenhum registro será enviado ao Supabase.');

  let offset = 0;
  let imported = 0;
  let skipped = 0;

  while (offset < MAX_ROWS) {
    const take = Math.min(BATCH_SIZE, MAX_ROWS - offset);
    const rows = await all(`
      SELECT
        fsq_place_id, name, latitude, longitude, address, locality, region, postcode,
        date_closed, tel, website, email, facebook_id, instagram, twitter,
        fsq_category_labels, unresolved_flags
      FROM places.datasets.places_os
      WHERE country = 'BR'
        AND latitude IS NOT NULL
        AND longitude IS NOT NULL
        AND latitude BETWEEN ${BBOX.south} AND ${BBOX.north}
        AND longitude BETWEEN ${BBOX.west} AND ${BBOX.east}
        AND date_closed IS NULL
        AND name IS NOT NULL
        AND TRIM(name) <> ''
      ORDER BY fsq_place_id
      LIMIT ${take} OFFSET ${offset};
    `);

    if (!rows.length) break;

    const payload = rows.map(toScoutlyRow).filter(Boolean);
    skipped += rows.length - payload.length;
    await upsert(payload);
    imported += payload.length;
    offset += rows.length;

    console.log(`[FSQ Import] Lidos ${offset.toLocaleString('pt-BR')} / ${Math.min(expected, MAX_ROWS).toLocaleString('pt-BR')} | preparados ${imported.toLocaleString('pt-BR')} | descartados ${skipped.toLocaleString('pt-BR')}`);
    if (rows.length < take) break;
  }

  console.log(`[FSQ Import] Concluído. ${DRY_RUN ? 'Registros preparados' : 'Registros enviados'}: ${imported.toLocaleString('pt-BR')}.`);
  db.close();
}

main().catch((error) => {
  console.error('[FSQ Import] Falha:', error?.message || error);
  try { db.close(); } catch {}
  process.exit(1);
});
