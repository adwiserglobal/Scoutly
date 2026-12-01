import duckdb from 'duckdb';

type FoursquareContacts = {
  phones: string[];
  emails: string[];
  websites: string[];
  socials: string[];
};

let database: duckdb.Database | null = null;
let initialization: Promise<duckdb.Database> | null = null;

function run(db: duckdb.Database, sql: string): Promise<void> {
  return new Promise((resolve, reject) => db.run(sql, (error) => error ? reject(error) : resolve()));
}

function all(db: duckdb.Database, sql: string): Promise<any[]> {
  return new Promise((resolve, reject) => db.all(sql, (error, rows) => error ? reject(error) : resolve(rows || [])));
}

function sqlText(value: string): string {
  return value.replace(/'/g, "''");
}

function normalizeEmail(value: unknown): string | null {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function normalizePhone(value: unknown): string | null {
  const phone = String(value || '').trim();
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? phone : null;
}

function normalizeWebsite(value: unknown): string | null {
  const raw = String(value || '').trim();
  if (!raw) return null;
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

async function getDatabase(): Promise<duckdb.Database> {
  if (database) return database;
  if (initialization) return initialization;

  initialization = (async () => {
    const token = String(process.env.FSQ_OS_PLACES_TOKEN || '').trim();
    if (!token) throw new Error('Foursquare OS Places token is not configured.');

    const db = new duckdb.Database(':memory:');
    await run(db, "SET home_directory='/tmp';");
    await run(db, "SET extension_directory='/tmp/duckdb_extensions';");
    await run(db, 'INSTALL httpfs; LOAD httpfs;');
    await run(db, 'INSTALL iceberg; LOAD iceberg;');
    await run(db, `CREATE SECRET fsq_portal (TYPE iceberg, TOKEN '${sqlText(token)}');`);
    await run(db, `
      ATTACH 'places' AS places (
        TYPE iceberg,
        SECRET fsq_portal,
        ENDPOINT 'https://catalog.h3-hub.foursquare.com/iceberg',
        READ_ONLY
      );
    `);
    database = db;
    return db;
  })();

  try {
    return await initialization;
  } catch (error) {
    initialization = null;
    throw error;
  }
}

/**
 * Returns additional public contact points only when an exact normalized business
 * name and a very close geographic position agree. No provider metadata is returned.
 */
export async function findFoursquareBusinessContacts(input: {
  name: string;
  latitude: number;
  longitude: number;
}): Promise<FoursquareContacts> {
  const empty: FoursquareContacts = { phones: [], emails: [], websites: [], socials: [] };
  const name = String(input.name || '').trim();
  const latitude = Number(input.latitude);
  const longitude = Number(input.longitude);
  if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return empty;
  if (!process.env.FSQ_OS_PLACES_TOKEN) return empty;

  const db = await getDatabase();
  const safeName = sqlText(name.toLocaleLowerCase('pt-BR'));
  const rows = await all(db, `
    SELECT name, latitude, longitude, tel, email, website, facebook_id, instagram, twitter
    FROM places.datasets.places_os
    WHERE country = 'BR'
      AND date_closed IS NULL
      AND name IS NOT NULL
      AND lower(trim(name)) = '${safeName}'
      AND latitude BETWEEN ${latitude - 0.0015} AND ${latitude + 0.0015}
      AND longitude BETWEEN ${longitude - 0.0018} AND ${longitude + 0.0018}
    LIMIT 12;
  `);

  const matches = rows.filter((row) => {
    const lat = Number(row.latitude);
    const lng = Number(row.longitude);
    return Number.isFinite(lat) && Number.isFinite(lng)
      && Math.abs(lat - latitude) <= 0.0015
      && Math.abs(lng - longitude) <= 0.0018;
  });

  const phones = new Set<string>();
  const emails = new Set<string>();
  const websites = new Set<string>();
  const socials = new Set<string>();

  for (const row of matches) {
    const phone = normalizePhone(row.tel);
    const email = normalizeEmail(row.email);
    const website = normalizeWebsite(row.website);
    if (phone) phones.add(phone);
    if (email) emails.add(email);
    if (website) websites.add(website);

    const facebook = String(row.facebook_id || '').trim();
    const instagram = String(row.instagram || '').trim().replace(/^@/, '');
    const twitter = String(row.twitter || '').trim().replace(/^@/, '');
    if (facebook) socials.add(`https://www.facebook.com/${encodeURIComponent(facebook)}`);
    if (instagram) socials.add(`https://www.instagram.com/${encodeURIComponent(instagram)}/`);
    if (twitter) socials.add(`https://x.com/${encodeURIComponent(twitter)}`);
  }

  return {
    phones: [...phones],
    emails: [...emails],
    websites: [...websites],
    socials: [...socials],
  };
}
