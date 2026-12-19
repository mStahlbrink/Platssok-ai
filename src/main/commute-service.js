// Real Road & Swedish Public Transit Commute Estimator
// - Uses OSRM public Table API (zero API key) for batched road driving duration & road distance
// - Estimates realistic Swedish bus/commuter-rail transit minutes for candidates without a driver's license
// - Optional live Trafiklab ResRobot v2.1 trip lookup if user configures a free API key

import { haversineKm } from './geocoder.js';

const OSRM_TABLE_BASE = 'https://router.project-osrm.org/table/v1/driving';
const RESROBOT_TRIP_API = 'https://api.resrobot.se/v2.1/trip';

// In-memory cache: "homeLat,homeLon|destLat,destLon" -> { driveMin, transitMin, roadKm, source }
const commuteCache = new Map();
const MAX_CACHE_ENTRIES = 2000;

function coordKey(home, dest) {
  return `${Number(home.lat).toFixed(3)},${Number(home.lon).toFixed(3)}|${Number(dest.lat).toFixed(3)},${Number(dest.lon).toFixed(3)}`;
}

export function estimateTransitMinutes(driveMin, roadKm) {
  const dMin = Math.max(1, Number(driveMin) || 0);
  const km = Math.max(0.2, Number(roadKm) || 0);
  if (km < 3) {
    // Urban walk / short city bus
    return Math.max(8, Math.round(km * 4.5 + 5));
  }
  if (km <= 60) {
    // Regional bus / commuter train (stops + walking/wait buffer)
    return Math.round(dMin * 1.45 + 12);
  }
  // Longer intercity regional train/bus
  return Math.round(dMin * 1.35 + 18);
}

export function fallbackCommuteFromCrowFlies(crowKm) {
  const km = Math.max(0.5, Number(crowKm) || 0);
  const roadKm = Math.round(km * 1.28 * 10) / 10;
  // Average Swedish mixed speed ~60 km/h on regional roads, ~35 km/h under 10 km
  const avgKmh = roadKm < 10 ? 35 : roadKm < 30 ? 55 : 70;
  const driveMin = Math.max(4, Math.round((roadKm / avgKmh) * 60));
  const transitMin = estimateTransitMinutes(driveMin, roadKm);
  return { driveMin, transitMin, roadKm: Math.round(roadKm), source: 'estimated' };
}

function setCache(key, value) {
  if (commuteCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = commuteCache.keys().next().value;
    commuteCache.delete(firstKey);
  }
  commuteCache.set(key, value);
}

/**
 * Enrich an array of JobTech ads with `_commute`:
 * `{ driveMin, transitMin, roadKm, primaryMin, mode: 'car' | 'transit', source: 'osrm' | 'estimated' }`
 * Performs at most 2 batched OSRM Table calls (up to 45 destinations per call) and caches results.
 */
export async function enrichJobsWithCommute(jobs, homeCoords, { hasLicense = false } = {}) {
  if (!Array.isArray(jobs) || !jobs.length) return jobs;
  if (!homeCoords || !Number.isFinite(Number(homeCoords.lat)) || !Number.isFinite(Number(homeCoords.lon))) {
    return jobs;
  }

  const mode = hasLicense ? 'car' : 'transit';
  const uncachedByKey = new Map();

  for (const job of jobs) {
    const coords = job?.workplace_address?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const key = coordKey(homeCoords, { lat, lon });
    if (!commuteCache.has(key) && !uncachedByKey.has(key)) {
      uncachedByKey.set(key, { key, lat, lon });
    }
  }

  // Fetch uncached destinations in batches of 45 via OSRM Table API
  const pending = [...uncachedByKey.values()].slice(0, 90);
  for (let offset = 0; offset < pending.length; offset += 45) {
    const chunk = pending.slice(offset, offset + 45);
    const coordStr = [
      `${Number(homeCoords.lon).toFixed(5)},${Number(homeCoords.lat).toFixed(5)}`,
      ...chunk.map((c) => `${c.lon.toFixed(5)},${c.lat.toFixed(5)}`)
    ].join(';');
    const url = `${OSRM_TABLE_BASE}/${coordStr}?sources=0&annotations=duration,distance`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'PlatsSok-AI-Desktop/4.6' }
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const durations = data?.durations?.[0];
        const distances = data?.distances?.[0];
        if (Array.isArray(durations) && Array.isArray(distances)) {
          for (let i = 0; i < chunk.length; i++) {
            const sec = durations[i + 1];
            const meters = distances[i + 1];
            if (typeof sec === 'number' && Number.isFinite(sec) && typeof meters === 'number' && Number.isFinite(meters)) {
              const driveMin = Math.max(2, Math.round(sec / 60));
              const roadKm = Math.max(1, Math.round(meters / 1000));
              const transitMin = estimateTransitMinutes(driveMin, meters / 1000);
              setCache(chunk[i].key, { driveMin, transitMin, roadKm, source: 'osrm' });
            }
          }
        }
      }
    } catch {
      clearTimeout(timer);
      // Graceful fallback below
    }
  }

  // Attach `_commute` to every job that has coordinates
  for (const job of jobs) {
    const coords = job?.workplace_address?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

    const key = coordKey(homeCoords, { lat, lon });
    let entry = commuteCache.get(key);
    if (!entry) {
      const crowKm =
        typeof job._distanceKm === 'number'
          ? job._distanceKm
          : haversineKm(homeCoords.lat, homeCoords.lon, lat, lon);
      entry = fallbackCommuteFromCrowFlies(crowKm);
    }

    job._commute = {
      driveMin: entry.driveMin,
      transitMin: entry.transitMin,
      roadKm: entry.roadKm,
      primaryMin: mode === 'car' ? entry.driveMin : entry.transitMin,
      mode,
      source: entry.source
    };
  }

  return jobs;
}

/**
 * Optional exact live Swedish public-transit trip lookup via Trafiklab ResRobot v2.1
 * (only invoked when user has configured a free ResRobot API key in Settings).
 */
export async function fetchResRobotTransitTrip(homeCoords, destCoords, apiKey) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) return { ok: false, error: 'Ingen Trafiklab ResRobot API-nyckel angiven.' };
  if (!homeCoords || !destCoords) return { ok: false, error: 'Saknar koordinater för resan.' };

  const params = new URLSearchParams({
    originCoordLat: String(homeCoords.lat),
    originCoordLong: String(homeCoords.lon),
    destCoordLat: String(destCoords.lat),
    destCoordLong: String(destCoords.lon),
    format: 'json',
    accessId: cleanKey
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${RESROBOT_TRIP_API}?${params.toString()}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    clearTimeout(timer);
    if (!res.ok) return { ok: false, error: `Trafiklab svarade med HTTP ${res.status}` };
    const data = await res.json();
    const trips = data?.Trip;
    if (!Array.isArray(trips) || !trips.length) {
      return { ok: false, error: 'Ingen kollektivtrafikförbindelse hittades för denna sträcka.' };
    }
    // Parse ISO 8601 duration (e.g. PT42M or PT1H15M)
    const parseIsoDur = (iso) => {
      const m = String(iso || '').match(/PT(?:(\d+)H)?(?:(\d+)M)?/i);
      if (!m) return null;
      return (Number(m[1] || 0) * 60) + Number(m[2] || 0);
    };
    const parsed = trips
      .map((t) => {
        const mins = parseIsoDur(t.duration);
        const legs = Array.isArray(t.LegList?.Leg) ? t.LegList.Leg : [];
        const lines = legs
          .map((l) => l.Product?.[0]?.name || l.name || '')
          .filter((n) => n && !/walk|gång/i.test(n));
        return mins ? { mins, changes: Math.max(0, lines.length - 1), lines } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.mins - b.mins);

    if (!parsed.length) return { ok: false, error: 'Kunde inte tolka restiden från Trafiklab.' };
    return { ok: true, ...parsed[0] };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, error: `Kunde inte nå Trafiklab: ${err.message}` };
  }
}
