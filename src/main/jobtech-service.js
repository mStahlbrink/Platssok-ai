// Arbetsförmedlingen Official JobTech API Service
import { haversineKm } from './geocoder.js';
import { detectAtsPlatform } from './cv-filter.js';

export const JOBTECH_SEARCH_API = 'https://jobsearch.api.jobtechdev.se/search';
export const JOBTECH_TAXONOMY_FIELDS_API =
  'https://taxonomy.api.jobtechdev.se/v1/taxonomy/main/concepts?type=occupation-field';

export const LEGACY_CAT_MAP = {
  ScwP_u4S_gP6: 'ScKy_FHB_7wT',
  R8da_MNr_C2S: 'RPTn_bxG_ExZ',
  wTEr_CBC_bqh: 'wTEr_CBC_bqh'
};

async function fetchWithRetry(url, opts = {}, retries = 2, timeoutMs = 15000) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...opts,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'PlatsSok-AI-Desktop/4.0',
          ...(opts.headers || {})
        }
      });
      clearTimeout(timer);
      if (res.status >= 500 && attempt < retries) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
  }
  throw lastError || new Error('Nätverksfel vid kontakt med Arbetsförmedlingen.');
}

export function buildJobSearchParams({
  q = '',
  regions = [],
  categories = [],
  published = 'all',
  remote = false,
  position = null, // { lat, lon }
  radiusKm = 0,
  limit = 100,
  offset = 0
} = {}) {
  const params = new URLSearchParams();
  if (q && String(q).trim()) params.append('q', String(q).trim());

  const useRadius =
    Number(radiusKm) > 0 &&
    position &&
    Number.isFinite(Number(position.lat)) &&
    Number.isFinite(Number(position.lon));

  if (useRadius) {
    // Native JobTech GPS radius search (automatically includes nearby municipalities across county lines)
    params.append('position', `${Number(position.lat).toFixed(5)},${Number(position.lon).toFixed(5)}`);
    params.append('position.radius', String(Math.max(5, Math.min(200, Math.round(Number(radiusKm))))));
  } else {
    for (const r of regions || []) {
      if (r) params.append('region', r);
    }
  }

  for (const c of categories || []) {
    if (c) {
      params.append('occupation-field', LEGACY_CAT_MAP[c] || c);
    }
  }
  if (published && published !== 'all') {
    const days = parseInt(String(published), 10);
    if (!Number.isNaN(days) && days > 0) {
      const since = new Date(Date.now() - days * 86400000);
      params.append('published-after', since.toISOString().slice(0, 19));
    }
  }
  if (remote) params.append('remote', 'true');
  params.append('limit', String(Math.max(1, Math.min(100, Number(limit) || 100))));
  params.append('offset', String(Math.max(0, Number(offset) || 0)));
  params.append('sort', 'pubdate-desc');
  return params;
}

export function deduplicateJobs(hits) {
  const seenIds = new Set();
  const seenKeys = new Set();
  const unique = [];

  for (const job of hits || []) {
    if (!job || !job.id || seenIds.has(job.id)) continue;
    const key = [
      (job.headline || '').trim().toLowerCase(),
      (job.employer?.name || '').trim().toLowerCase(),
      (job.workplace_address?.municipality || '').trim().toLowerCase()
    ].join('|');
    if (seenKeys.has(key)) continue;
    seenIds.add(job.id);
    seenKeys.add(key);
    unique.push(job);
  }
  return unique;
}

export function classifyApplicationMethod(job) {
  const app = job?.application_details || {};
  const externalUrl = app.url || '';
  const email = app.email || '';
  const webpageUrl =
    job?.webpage_url || (job?.id ? `https://arbetsformedlingen.se/platsbanken/annonser/${job.id}` : '');

  if (externalUrl) {
    return { type: 'web', url: externalUrl, email, webpageUrl };
  }
  if (email && !externalUrl) {
    return { type: 'email', url: webpageUrl, email, webpageUrl };
  }
  return { type: 'platsbanken', url: webpageUrl, email, webpageUrl };
}

export async function fetchOccupationFields() {
  const res = await fetchWithRetry(JOBTECH_TAXONOMY_FIELDS_API);
  if (!res.ok) throw new Error(`Taxonomy API HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data
    .map((item) => ({
      id: item['taxonomy/id'] || item.id,
      name: item['taxonomy/preferred-label'] || item.preferred_label || item.label
    }))
    .filter((x) => x.id && x.name)
    .sort((a, b) => a.name.localeCompare(b.name, 'sv'));
}

export async function searchJobs(opts = {}) {
  const params = buildJobSearchParams(opts);
  const res = await fetchWithRetry(`${JOBTECH_SEARCH_API}?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Arbetsförmedlingen API svarade med HTTP ${res.status}`);
  }
  const data = await res.json();
  const homePos = opts.homeCoords || opts.position || null;
  const rawHits = Array.isArray(data.hits) ? data.hits : [];
  const hits = deduplicateJobs(rawHits).map((job) => {
    const coords = job.workplace_address?.coordinates;
    // JobTech returns coordinates as [longitude, latitude]
    const distanceKm =
      homePos && Array.isArray(coords) && coords.length >= 2
        ? haversineKm(homePos.lat, homePos.lon, coords[1], coords[0])
        : null;
    const applyMeta = classifyApplicationMethod(job);
    const enriched = {
      ...job,
      _applyMeta: applyMeta,
      _distanceKm: distanceKm
    };
    enriched._ats = detectAtsPlatform(enriched);
    return enriched;
  });
  const totalAds = data.total?.value ?? hits.length;
  const totalVacancies =
    data.positions ?? hits.reduce((sum, j) => sum + (j.number_of_vacancies || 1), 0);
  return { hits, rawFetchedCount: rawHits.length, totalAds, totalVacancies };
}
