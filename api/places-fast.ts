import type { VercelRequest, VercelResponse } from '@vercel/node';
import duckdb from 'duckdb';
import { queryBrazilPlaces, hasBrazilPlacesDatabase } from '../server/brazilPlacesService.js';
import { queryOvertureViaApi } from '../server/overtureHttpService.js';
import { queryOsmPlacesInBBox } from '../server/osmPlacesService.js';
import { hasPlacesTiles, queryPlacesTiles } from '../server/placesTiles.js';
import { protectBusinessListForClient } from '../server/businessSealService.js';

const BRAZIL_INDEX_BBOX = {
  west: -47.2,
  south: -24.2,
  east: -45.65,
  north: -23.15,
};

function fullyInsideBrazilIndex(west: number, south: number, east: number, north: number) {
  return (
    west >= BRAZIL_INDEX_BBOX.west &&
    south >= BRAZIL_INDEX_BBOX.south &&
    east <= BRAZIL_INDEX_BBOX.east &&
    north <= BRAZIL_INDEX_BBOX.north
  );
}

async function queryOvertureDirect(
  west: number,
  south: number,
  east: number,
  north: number,
  limit: number,
  zoom?: number,
) {
  const { queryPlacesInBBox } = await import('../server/overtureService.js');
  return queryPlacesInBBox(west, south, east, north, limit, zoom);
}

function safeResult(result: any, source?: string) {
  const places = protectBusinessListForClient(Array.isArray(result?.places) ? result.places : []);
  return {
    ...result,
    places,
    ...(source ? { source } : {}),
    total: places.length,
  };
}


async function handleFoursquareReadOnlyTest(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  const expectedKey = process.env.FSQ_TEST_RUNNER_KEY;
  const suppliedKey = typeof req.query.key === 'string' ? req.query.key : '';
  if (!expectedKey || suppliedKey !== expectedKey) {
    return res.status(404).json({ ok: false, error: 'Not found' });
  }

  const fsqToken = process.env.FSQ_OS_PLACES_TOKEN?.trim();
  if (!fsqToken) {
    return res.status(400).json({ ok: false, error: 'FSQ_OS_PLACES_TOKEN não está configurado ou está vazio.' });
  }

  const bbox = { west: -47.20, south: -24.20, east: -45.65, north: -23.15 };
  const db = new duckdb.Database(':memory:');
  const run = (sql: string) => new Promise<void>((resolve, reject) => {
    db.run(sql, (error) => error ? reject(error) : resolve());
  });
  const all = (sql: string) => new Promise<any[]>((resolve, reject) => {
    db.all(sql, (error, rows) => error ? reject(error) : resolve(rows || []));
  });

  try {
    await run("SET home_directory='/tmp';");
    await run("SET extension_directory='/tmp/duckdb_extensions';");
    await run('INSTALL httpfs; LOAD httpfs;');
    await run('INSTALL iceberg; LOAD iceberg;');
    await run(`CREATE SECRET fsq_portal (TYPE iceberg, TOKEN '${fsqToken.replace(/'/g, "''")}');`);
    await run(`
      ATTACH 'places' AS places (
        TYPE iceberg,
        SECRET fsq_portal,
        ENDPOINT 'https://catalog.h3-hub.foursquare.com/iceberg',
        READ_ONLY
      );
    `);

    const where = `
      country = 'BR'
      AND latitude BETWEEN ${bbox.south} AND ${bbox.north}
      AND longitude BETWEEN ${bbox.west} AND ${bbox.east}
      AND date_closed IS NULL
      AND name IS NOT NULL
      AND TRIM(name) <> ''
    `;

    const statsRows = await all(`
      SELECT COUNT(*) AS total,
        COUNT(tel) AS with_phone,
        COUNT(website) AS with_website,
        COUNT(email) AS with_email,
        COUNT(facebook_id) + COUNT(instagram) + COUNT(twitter) AS social_fields
      FROM places.datasets.places_os
      WHERE ${where};
    `);
    const stats = statsRows[0] || {};
    const total = Number(stats.total || 0);

    const sample = await all(`
      SELECT fsq_place_id, name, locality, region, fsq_category_labels,
        latitude, longitude, tel, website, email
      FROM places.datasets.places_os
      WHERE ${where}
      LIMIT 12;
    `);

    return res.status(200).json({
      ok: true,
      readOnly: true,
      source: 'Foursquare OS Places',
      region: 'Grande São Paulo (piloto)',
      bbox,
      stats: {
        total,
        withPhone: Number(stats.with_phone || 0),
        withWebsite: Number(stats.with_website || 0),
        withEmail: Number(stats.with_email || 0),
        socialFields: Number(stats.social_fields || 0),
        phoneCoveragePct: total ? Number((100 * Number(stats.with_phone || 0) / total).toFixed(1)) : 0,
        websiteCoveragePct: total ? Number((100 * Number(stats.with_website || 0) / total).toFixed(1)) : 0,
        emailCoveragePct: total ? Number((100 * Number(stats.with_email || 0) / total).toFixed(1)) : 0
      },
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
        hasEmail: Boolean(row.email)
      })),
      note: 'Consulta somente leitura. Nenhum dado foi gravado no Scoutly.'
    });
  } catch (error: any) {
    console.error('[FSQ Read-only Test]', error?.message || error);
    return res.status(502).json({
      ok: false,
      source: 'Foursquare OS Places',
      error: error?.message || 'Falha na consulta ao catálogo Foursquare.',
      note: 'Nenhum dado foi gravado no Scoutly.'
    });
  } finally {
    try { db.close(); } catch {}
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  if (req.query.__scoutly_fsq_test === '1') {
    return handleFoursquareReadOnlyTest(req, res);
  }

  try {
    const west = Number(req.query.west);
    const south = Number(req.query.south);
    const east = Number(req.query.east);
    const north = Number(req.query.north);
    const limit = req.query.limit ? Number(req.query.limit) : 2000;
    const zoom = req.query.zoom ? Number(req.query.zoom) : undefined;

    if (![west, south, east, north].every(Number.isFinite)) {
      return res.status(400).json({ error: 'Parâmetros de coordenadas inválidos.', places: [] });
    }

    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 5000));
    const internalFallback = String(req.headers['x-scoutly-internal-fallback'] || '') === '1';

    if (internalFallback) {
      const overture = await queryOvertureDirect(west, south, east, north, safeLimit, zoom);
      res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=300');
      return res.status(200).json(safeResult(overture, 'overture'));
    }

    const insideBrazilIndex = fullyInsideBrazilIndex(west, south, east, north);

    if (insideBrazilIndex && hasBrazilPlacesDatabase()) {
      try {
        const result = await queryBrazilPlaces(west, south, east, north, safeLimit);
        if (result.places.length > 0) {
          res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=300');
          return res.status(200).json(safeResult(result));
        }
        console.warn('[Fast Places] Local index returned 0 places; trying OSM national fallback.');
      } catch (err: any) {
        console.warn('[Fast Places] Local index unavailable; trying OSM national fallback:', err.message);
      }
    }

    // Worldwide index (Overture -> PMTiles on object storage): a handful of ranged reads,
    // the same speed in any city. Falls through to OSM only if it is not configured or fails.
    if (hasPlacesTiles()) {
      try {
        // Wide views are clustered anyway: 2,500 of the most confident places is plenty and halves the payload.
        const tiles = await queryPlacesTiles(west, south, east, north, zoom && zoom >= 15 ? safeLimit : Math.min(safeLimit, 2500));
        if (tiles.places.length > 0) {
          res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
          res.setHeader('X-Scoutly-Places-Source', `tiles:${tiles.release || 'unknown'}:${tiles.tiles}`);
          return res.status(200).json(safeResult(tiles, 'scoutly-places'));
        }
      } catch (err: any) {
        console.warn('[Fast Places] Places tiles unavailable; trying OSM fallback:', err?.message || err);
      }
    }

    try {
      const osm = await queryOsmPlacesInBBox(
        west,
        south,
        east,
        north,
        Math.min(safeLimit, zoom && zoom >= 14 ? 1800 : 1000),
      );
      if (osm.places.length > 0) {
        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=600');
        return res.status(200).json(safeResult(osm, 'openstreetmap'));
      }
      console.warn('[Fast Places] OSM returned 0 places; using heavy Overture fallback.');
    } catch (err: any) {
      console.warn('[Fast Places] OSM fallback unavailable; using heavy Overture fallback:', err?.message || err);
    }

    const fallback = await queryOvertureViaApi(west, south, east, north, safeLimit, zoom);
    res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=300');
    return res.status(200).json(safeResult(fallback, 'overture'));
  } catch (err: any) {
    console.error('[API /api/places-fast Error]:', err);
    return res.status(500).json({
      error: err?.message || 'Erro ao consultar estabelecimentos.',
      places: [],
    });
  }
}
