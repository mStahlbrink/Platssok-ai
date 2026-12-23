// External Job URL Fetcher, Swedish Ad Highlight Extractor & Recruiter Contact Normalizer
import { detectAtsPlatform } from './cv-filter.js';

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function findJobPostingNode(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findJobPostingNode(item);
      if (found) return found;
    }
    return null;
  }
  const t = obj['@type'];
  if (t === 'JobPosting' || (Array.isArray(t) && t.includes('JobPosting'))) {
    return obj;
  }
  if (Array.isArray(obj['@graph'])) {
    return findJobPostingNode(obj['@graph']);
  }
  return null;
}

function extractMeta(html, attrName, attrVal) {
  const rx1 = new RegExp(
    `<meta[^>]*\\b${attrName}\\s*=\\s*["']${attrVal}["'][^>]*\\bcontent\\s*=\\s*["']([^"']+)["']`,
    'i'
  );
  const rx2 = new RegExp(
    `<meta[^>]*\\bcontent\\s*=\\s*["']([^"']+)["'][^>]*\\b${attrName}\\s*=\\s*["']${attrVal}["']`,
    'i'
  );
  const m = html.match(rx1) || html.match(rx2);
  return m ? stripHtmlToText(m[1]) : '';
}

/**
 * Parse a fetched HTML page into a normalized PlatsSök job object (supports schema.org JobPosting JSON-LD + HTML fallback).
 */
export function parseExternalJobHtml(html, rawUrl) {
  const url = String(rawUrl || '').trim();
  let hostLabel = '';
  try {
    hostLabel = new URL(url).hostname.replace(/^www\./, '');
  } catch {}

  let posting = null;
  const ldMatches = String(html || '').matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of ldMatches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      const found = findJobPostingNode(parsed);
      if (found) {
        posting = found;
        break;
      }
    } catch {}
  }

  let headline = '';
  let employer = '';
  let municipality = '';
  let description = '';
  let deadline = '';
  let employmentType = '';
  let remoteWork = false;

  if (posting) {
    headline = stripHtmlToText(posting.title || posting.name || '');
    employer = stripHtmlToText(
      typeof posting.hiringOrganization === 'string'
        ? posting.hiringOrganization
        : posting.hiringOrganization?.name || ''
    );
    const loc = Array.isArray(posting.jobLocation) ? posting.jobLocation[0] : posting.jobLocation;
    municipality = stripHtmlToText(
      loc?.address?.addressLocality || loc?.address?.addressRegion || loc?.name || ''
    );
    description = stripHtmlToText(posting.description || '');
    deadline = String(posting.validThrough || '').slice(0, 10);
    employmentType = Array.isArray(posting.employmentType)
      ? posting.employmentType.join(', ')
      : String(posting.employmentType || '');
    remoteWork = /telecommute|remote/i.test(String(posting.jobLocationType || ''));
  }

  if (!headline) {
    const ogTitle = extractMeta(html, 'property', 'og:title');
    const titleTag = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    const h1Tag = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '';
    headline = stripHtmlToText(h1Tag || ogTitle || titleTag).slice(0, 140);
  }
  if (!employer) {
    employer = extractMeta(html, 'property', 'og:site_name') || hostLabel || 'Extern arbetsgivare';
  }
  if (!description || description.length < 60) {
    const mainBlock =
      (html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) || [])[1] ||
      (html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) || [])[1] ||
      (html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i) || [])[1] ||
      html;
    const bodyText = stripHtmlToText(mainBlock);
    if (bodyText.length > description.length) {
      description = bodyText.slice(0, 6000);
    }
  }

  return buildExternalJobObject({
    url,
    headline: headline || 'Extern jobbannons',
    employer,
    municipality,
    description,
    deadline,
    employmentType,
    remoteWork
  });
}

export function buildExternalJobObject({
  url = '',
  headline = '',
  employer = '',
  municipality = '',
  description = '',
  deadline = '',
  employmentType = '',
  remoteWork = false,
  email = ''
} = {}) {
  const cleanUrl = String(url || '').trim();
  const cleanEmail = String(email || '').trim();
  const idSeed = `${cleanUrl}|${headline}|${employer}`.toLowerCase();
  let hash = 0;
  for (let i = 0; i < idSeed.length; i++) {
    hash = ((hash << 5) - hash + idSeed.charCodeAt(i)) | 0;
  }
  const id = `ext_${Math.abs(hash).toString(36)}_${Date.now().toString(36).slice(-4)}`;
  const applyType = cleanEmail && !cleanUrl ? 'email' : 'web';

  const job = {
    id,
    headline: String(headline || 'Extern jobbannons').trim().slice(0, 160),
    employer: { name: String(employer || 'Extern arbetsgivare').trim().slice(0, 120) },
    workplace_address: {
      municipality: String(municipality || '').trim().slice(0, 80),
      region: ''
    },
    description: { text: String(description || '').trim().slice(0, 8000) },
    publication_date: new Date().toISOString(),
    application_deadline: deadline || null,
    employment_type: employmentType ? { label: employmentType } : null,
    remote_work: !!remoteWork || /\b(distans|remote|hybrid)\b/i.test(`${headline} ${description.slice(0, 800)}`),
    driving_license_required: /\b(b-?körkort\s+(är\s+ett\s+krav|krävs)|krav\s+på\s+(b-?)?körkort)\b/i.test(description),
    webpage_url: cleanUrl,
    application_details: {
      url: cleanUrl,
      email: cleanEmail
    },
    application_contacts: cleanEmail ? [{ name: '', description: 'Ansökan', email: cleanEmail, telephone: '' }] : [],
    _applyMeta: {
      type: applyType,
      url: cleanUrl,
      email: cleanEmail,
      webpageUrl: cleanUrl
    },
    _isExternal: true
  };
  job._ats = detectAtsPlatform(job);
  return job;
}

export async function fetchExternalJobFromUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, blocked: false, error: 'Ange en giltig webbadress som börjar med https://', job: null };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'sv-SE,sv;q=0.9,en;q=0.8'
      }
    });
    clearTimeout(timer);
    const finalUrl = res.url || url;
    if (!res.ok) {
      return {
        ok: false,
        blocked: res.status === 401 || res.status === 403 || res.status === 429 || res.status === 999,
        error: `Sidan svarade HTTP ${res.status} — klistra in titel och annonstext manuellt nedan istället.`,
        job: buildExternalJobObject({ url: finalUrl })
      };
    }
    const html = await res.text();
    const job = parseExternalJobHtml(html, finalUrl);
    const looksBlocked =
      (job.description?.text || '').length < 80 ||
      /just a moment|cloudflare|enable javascript|sign in to view|logga in för att se/i.test(
        `${job.headline} ${job.description?.text || ''}`
      );
    return {
      ok: !looksBlocked,
      blocked: looksBlocked,
      error: looksBlocked
        ? 'Sidan kräver inloggning eller blockerar direktläsning (vanligt på LinkedIn/Indeed) — klistra in annonstexten nedan så fixar AI resten!'
        : '',
      job
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      blocked: true,
      error: `Kunde inte hämta sidan (${err.message}) — fyll i titel/text manuellt nedan.`,
      job: buildExternalJobObject({ url })
    };
  }
}

/**
 * Extract structured recruiter contact objects from JobTech `application_contacts` or fallback email.
 */
export function extractRecruiterContacts(job) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(job?.application_contacts) ? job.application_contacts : [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const name = String(c.name || '').trim();
    const email = String(c.email || '').trim();
    const telephone = String(c.telephone || '').trim();
    const description = String(c.description || c.contact_type || '').trim();
    if (!name && !email && !telephone) continue;
    const key = `${name.toLowerCase()}|${email.toLowerCase()}|${telephone}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, description, email, telephone });
  }
  const fallbackEmail = String(job?._applyMeta?.email || job?.application_details?.email || '').trim();
  if (fallbackEmail && !out.some((c) => c.email.toLowerCase() === fallbackEmail.toLowerCase())) {
    out.push({ name: '', description: 'Ansökningsmejl', email: fallbackEmail, telephone: '' });
  }
  return out.slice(0, 4);
}

/**
 * Extract high-signal Swedish & tech job flags so users can triage ads in 2 seconds.
 */
export function extractJobHighlights(job) {
  if (!job) return [];
  const title = String(job.headline || '');
  const desc = String(job.description?.text || job.description?.text_formatted || '');
  const text = `${title}\n${desc}`;
  const flags = [];

  if (/urval(\s+och\s+intervjuer)?\s+(sker|görs)\s+löpande|löpande\s+urval|tillsättas\s+(innan|före)\s+sista|rolling\s+basis/i.test(text)) {
    flags.push({ id: 'rolling', label: 'Urval sker löpande', tone: 'warn', hint: 'Tjänsten kan tillsättas före sista ansökningsdag — sök snart!' });
  }
  if (/säkerhetsprövning|registerkontroll|säkerhetsklass|svenskt\s+medborgarskap|security\s+clearance/i.test(text)) {
    flags.push({ id: 'clearance', label: 'Säkerhetsprövning', tone: 'accent', hint: 'Annonsen nämner säkerhetsprövning eller säkerhetsklassning' });
  }
  if (job.driving_license_required === true) {
    flags.push({ id: 'license', label: 'Körkort krävs', tone: 'danger', hint: 'Arbetsgivaren har markerat krav på körkort' });
  }
  if (job.remote_work || /\b(hybridarbete|hybrid|distansarbete|remote)\b/i.test(text.slice(0, 1800))) {
    flags.push({ id: 'remote', label: job.remote_work ? 'Distans' : 'Hybrid / Distans', tone: 'success', hint: 'Möjlighet till hybrid- eller distansarbete' });
  }
  // Detect English ad text
  const engHits = (text.slice(0, 900).match(/\b(the|and|with|you will|we are looking|responsibilities|requirements|apply now)\b/gi) || []).length;
  if (engHits >= 4) {
    flags.push({ id: 'english', label: 'Engelska', tone: 'accent', hint: 'Annonsen är skriven på engelska' });
  }
  if (/\b(kvällar\s+och\s+helger|skiftarbete|oregelbundna\s+arbetstider|2-?skift|3-?skift|nattskift)\b/i.test(text)) {
    flags.push({ id: 'shifts', label: 'Skift / Helg', tone: 'neutral', hint: 'Annonsen nämner skift-, kvälls- eller helgarbete' });
  }
  if (/\b(sommarjobb|säsongsanställning|feriejobb|extrajobb|timvikarie)\b/i.test(title)) {
    flags.push({ id: 'seasonal', label: 'Extra / Säsong', tone: 'neutral', hint: 'Säsongs-, sommar- eller extrajobb' });
  }
  return flags;
}
