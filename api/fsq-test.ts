import type { VercelRequest, VercelResponse } from '@vercel/node';
import duckdb from 'duckdb';

const BBOX = { west: -47.20, south: -24.20, east: -45.65, north: -23.15 };

function run(db: duckdb.Database, sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    db.run(sql, (error) => error ? reject(error) : resolve());
  });
}

function all(db: duckdb.Database, sql: string): Promise<any[]> {
  return new Promise((resolve, reject) => {
    db.all(sql, (error, rows) => error ? reject(error) : resolve(rows || []));
  });
}

function escapeSql(value: string): string {
  return value.replace(/'/g, "''");
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const expectedKey = process.env.FSQ_TEST_RUNNER_KEY;
  const suppliedKey = typeof req.query.key === 'string' ? req.query.key : '';
  if (!expectedKey || suppliedKey.length !== expectedKey.length || suppliedKey !== expectedKey) {
    return res.status(404).json({ ok: false, error: 'Not found' });
  }

  const fsqToken = process.env.FSQ_OS_PLACES_TOKEN?.trim();
  if (!fsqToken) {
    return res.status(400).json({ ok: false, error: 'FSQ_OS_PLACES_TOKEN não está configurado.' });
  }

  const db = new duckdb.Database(':memory:');

  try {
    await run(db, "SET home_directory='/tmp';");
    await run(db, "SET extension_directory='/tmp/duckdb_extensions';");
    await run(db, 'INSTALL httpfs; LOAD httpfs;');
    await run(db, 'INSTALL iceberg; LOAD iceberg;');
    await run(db, `CREATE SECRET fsq_portal (TYPE iceberg, TOKEN '${escapeSql(fsqToken)}');`);
    await run(db, `
      ATTACH 'places' AS places (
        TYPE iceberg,
        SECRET fsq_portal,
        ENDPOINT 'https://catalog.h3-hub.foursquare.com/iceberg',
        READ_ONLY
      );
    `);

    const where = `
      country = 'BR'
      AND latitude BETWEEN ${BBOX.south} AND ${BBOX.north}
      AND longitude BETWEEN ${BBOX.west} AND ${BBOX.east}
      AND date_closed IS NULL
      AND name IS NOT NULL
      AND TRIM(name) <> ''
    `;

    const [stats] = await all(db, `
      SELECT
        COUNT(*) AS total,
        COUNT(tel) AS with_phone,
        COUNT(website) AS with_website,
        COUNT(email) AS with_email,
        COUNT(facebook_id) + COUNT(instagram) + COUNT(twitter) AS social_fields
      FROM places.datasets.places_os
      WHERE ${where};
    `);

    const sample = await all(db, `
      SELECT
        fsq_place_id,
        name,
        locality,
        region,
        fsq_category_labels,
        latitude,
        longitude,
        tel,
        website,
        email
      FROM places.datasets.places_os
      WHERE ${where}
      LIMIT 15;
    `);

    const categories = await all(db, `
      SELECT label, COUNT(*) AS total
      FROM places.datasets.places_os,
      UNNEST(fsq_category_labels) AS category(label)
      WHERE ${where}
      GROUP BY label
      ORDER BY total DESC
      LIMIT 12;
    `);

    const total = Number(stats?.total || 0);
    return res.status(200).json({
      ok: true,
      readOnly: true,
      source: 'Foursquare OS Places',
      region: 'Grande São Paulo (piloto)',
      bbox: BBOX,
      stats: {
        total,
        withPhone: Number(stats?.with_phone || 0),
        withWebsite: Number(stats?.with_website || 0),
        withEmail: Number(stats?.with_email || 0),
        socialFields: Number(stats?.social_fields || 0),
        phoneCoveragePct: total ? Number((100 * Number(stats?.with_phone || 0) / total).toFixed(1)) : 0,
        websiteCoveragePct: total ? Number((100 * Number(stats?.with_website || 0) / total).toFixed(1)) : 0,
        emailCoveragePct: total ? Number((100 * Number(stats?.with_email || 0) / total).toFixed(1)) : 0,
      },
      topCategories: categories.map((row) => ({ category: row.label, total: Number(row.total) })),
      sample: sample.map((row) => ({
        id: row.fsq_place_id,
        name: row.name,
        city: row.locality,
        region: row.region,
        categories: row.fsq_category_labels,
        latitude: Number(row.latitude),
        longitude: Number(row.longitude),
        hasPhone: Boolean(row.tel),
        hasWebsite: Boolean(row.website),
        hasEmail: Boolean(row.email),
      })),
      note: 'Consulta somente leitura. Nenhum dado foi gravado no Scoutly.',
    });
  } catch (error: any) {
    console.error('[FSQ Read-only Test]', error?.message || error);
    return res.status(502).json({
      ok: false,
      source: 'Foursquare OS Places',
      error: error?.message || 'Falha na consulta ao catálogo Foursquare.',
      note: 'Nenhum dado foi gravado no Scoutly.',
    });
  } finally {
    try { db.close(); } catch {}
  }
}
