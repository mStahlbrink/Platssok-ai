// Hardened Gemini AI Service — runs in main process (no CORS issues, API key stays private)
import { extractTextFromPdfBufferFallback } from './pdf-generator.js';

const PREFERRED_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-flash-lite-latest',
  'gemini-flash-latest'
];

let cachedWorkingModel = null;
let cachedForKeyHash = '';

function hashKeyPrefix(key) {
  const s = String(key || '');
  return `${s.slice(0, 6)}:${s.length}`;
}

export function cleanApiKey(raw) {
  return String(raw || '').replace(/[\r\n\s"']/g, '').trim();
}

export function resetModelCache() {
  cachedWorkingModel = null;
  cachedForKeyHash = '';
}

export function getCachedModel() {
  return cachedWorkingModel;
}

function repairJsonCandidate(str) {
  const input = String(str || '').replace(/^\uFEFF/, '');
  // Walk character-by-character so string literals (e.g. "Linköping, ort: okänd") are preserved untouched.
  let out = '';
  let inString = false;
  let stringQuote = '"';
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === stringQuote) {
        inString = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      stringQuote = ch;
      out += ch;
      continue;
    }

    // Strip // line comments outside strings
    if (ch === '/' && input[i + 1] === '/') {
      const nl = input.indexOf('\n', i);
      if (nl === -1) break;
      i = nl - 1;
      continue;
    }

    // Strip /* block comments */ outside strings
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    // Quote unquoted identifier keys immediately after { or ,
    if (ch === '{' || ch === ',') {
      out += ch;
      const rest = input.slice(i + 1);
      const m = rest.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/);
      if (m) {
        out += `${m[1]}"${m[2]}"${m[3]}`;
        i += m[0].length;
      }
      continue;
    }

    out += ch;
  }

  // Remove trailing commas outside strings before ] or }
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    cleaned += ch;
  }

  return cleaned.trim();
}

export function parseGeminiJson(text) {
  const cleaned = String(text || '').trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : cleaned;

  const tryParse = (raw) => {
    try {
      return { ok: true, value: JSON.parse(raw) };
    } catch {
      try {
        return { ok: true, value: JSON.parse(repairJsonCandidate(raw)) };
      } catch (err) {
        return { ok: false, err };
      }
    }
  };

  const direct = tryParse(candidate);
  if (direct.ok) return direct.value;

  const startObj = candidate.indexOf('{');
  const startArr = candidate.indexOf('[');
  let start = -1;
  if (startObj !== -1 && startArr !== -1) start = Math.min(startObj, startArr);
  else start = Math.max(startObj, startArr);

  if (start !== -1) {
    const endObj = candidate.lastIndexOf('}');
    const endArr = candidate.lastIndexOf(']');
    const end = Math.max(endObj, endArr);
    if (end > start) {
      const sliced = tryParse(candidate.slice(start, end + 1));
      if (sliced.ok) return sliced.value;
      throw sliced.err;
    }
  }
  throw new Error('Kunde inte tolka JSON-svaret från Gemini.');
}

async function sendGenerateContent(prompt, expectJson, apiKey, modelName, useHeader, responseSchema = null, inlineData = null) {
  const baseUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
  const url = useHeader ? baseUrl : `${baseUrl}?key=${encodeURIComponent(apiKey)}`;
  const headers = { 'Content-Type': 'application/json' };
  if (useHeader) headers['x-goog-api-key'] = apiKey;

  const parts = [{ text: prompt }];
  if (inlineData && inlineData.mimeType && inlineData.data) {
    parts.push({ inlineData: { mimeType: inlineData.mimeType, data: inlineData.data } });
  }
  const body = { contents: [{ parts }] };
  if (expectJson) {
    body.generationConfig = { responseMimeType: 'application/json' };
    if (responseSchema) {
      body.generationConfig.responseSchema = responseSchema;
    }
  }

  let res;
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      clearTimeout(timer);
    } catch (err) {
      clearTimeout(timer);
      if (attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
      continue;
    }

    if (res.status !== 429 && res.status !== 503) break;
    await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error?.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const text = data.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || '')
    .join('')
    .trim();
  if (!text) throw new Error('Tomt svar från Gemini.');
  return text;
}

async function discoverAvailableModel(apiKey) {
  try {
    const useHeader = apiKey.startsWith('AQ.');
    const url = useHeader
      ? 'https://generativelanguage.googleapis.com/v1beta/models'
      : `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
    const headers = useHeader ? { 'x-goog-api-key': apiKey } : {};
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const res = await fetch(url, { headers, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;

    const data = await res.json();
    const models = (data.models || [])
      .filter(
        (m) =>
          (m.supportedGenerationMethods || []).includes('generateContent') &&
          /gemini/i.test(m.name || '') &&
          !/tts|image|embedding/i.test(m.name || '')
      )
      .map((m) => m.name.replace(/^models\//, ''))
      .filter((m) => !/^gemini-(1\.0|1\.5|2\.0|2\.5)/i.test(m));

    return (
      models.find((m) => /3\.5.*flash-lite/i.test(m)) ||
      models.find((m) => /flash-lite/i.test(m)) ||
      models.find((m) => /3.*flash/i.test(m)) ||
      models.find((m) => /flash/i.test(m)) ||
      models[0] ||
      null
    );
  } catch {
    return null;
  }
}

export async function callGemini(prompt, { apiKey, expectJson = false, responseSchema = null, inlineData = null } = {}) {
  const key = cleanApiKey(apiKey);
  if (!key) {
    throw new Error(
      'Ingen Gemini API-nyckel angiven. Lägg till din API-nyckel under Profil & Inställningar -> AI & API-nyckel.'
    );
  }

  const keyHash = hashKeyPrefix(key);
  if (keyHash !== cachedForKeyHash) {
    cachedWorkingModel = null;
    cachedForKeyHash = keyHash;
  }

  const useHeaderPrimary = key.startsWith('AQ.');
  const modelsToTry = cachedWorkingModel
    ? [cachedWorkingModel, ...PREFERRED_MODELS.filter((m) => m !== cachedWorkingModel)]
    : [...PREFERRED_MODELS];

  const errors = [];

  for (const model of modelsToTry) {
    try {
      const text = await sendGenerateContent(prompt, expectJson, key, model, useHeaderPrimary, responseSchema, inlineData);
      cachedWorkingModel = model;
      return { text, model };
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
      if (err.status === 401 || err.status === 403) {
        // Try alternate auth mode once before failing
        try {
          const textAlt = await sendGenerateContent(prompt, expectJson, key, model, !useHeaderPrimary, responseSchema, inlineData);
          cachedWorkingModel = model;
          return { text: textAlt, model };
        } catch (altErr) {
          errors.push(`${model} (alt): ${altErr.message}`);
        }
      }
      if (err.status === 429) break;
    }
  }

  const liveModel = await discoverAvailableModel(key);
  if (liveModel && !modelsToTry.includes(liveModel)) {
    try {
      const text = await sendGenerateContent(prompt, expectJson, key, liveModel, useHeaderPrimary, responseSchema, inlineData);
      cachedWorkingModel = liveModel;
      return { text, model: liveModel };
    } catch (err) {
      errors.push(`${liveModel}: ${err.message}`);
    }
  }

  const rawMsg = errors.join(' | ');
  if (/API key not valid|ACCESS_TOKEN_TYPE_UNSUPPORTED|UNAUTHENTICATED/i.test(rawMsg)) {
    throw new Error(
      'Google nekade API-nyckeln. Kontrollera att nyckeln är korrekt och aktiv på aistudio.google.com/api-keys.'
    );
  }
  throw new Error(rawMsg || 'Gemini API-anropet misslyckades.');
}

export async function testGeminiConnection(apiKey) {
  resetModelCache();
  const { text, model } = await callGemini('Svara med ett enda ord: OK', {
    apiKey,
    expectJson: false
  });
  return { ok: true, model, reply: text.slice(0, 30) };
}

export const BANNED_CLICHES = [
  'spindeln i nätet',
  'brinner för',
  'bollar i luften',
  'jag är övertygad om att',
  'med stort intresse läste jag',
  'med stort intresse såg jag',
  'passar som handen i handsken',
  'framåtlutad',
  'prestigelös',
  'min passion för',
  'tillföra mervärde',
  'en spännande möjlighet',
  'tveka inte att höra av er'
];

export function detectCoverLetterCliches(text) {
  const lower = String(text || '').toLowerCase();
  return BANNED_CLICHES.filter((phrase) => lower.includes(phrase));
}

export function extractRecentOpenings(appliedJobs = [], currentEmployer = '') {
  if (!Array.isArray(appliedJobs) || !appliedJobs.length) return [];
  const empNorm = String(currentEmployer || '')
    .toLowerCase()
    .replace(/\b(ab|sverige|sweden|group|koncernen)\b/g, '')
    .trim()
    .split(/\s+/)[0] || '';

  const withLetters = appliedJobs.filter((x) => x && typeof x.coverLetter === 'string' && x.coverLetter.trim().length > 40);
  // Prioritize applications to the same employer chain so branch applications always sound fresh
  const sameChain = empNorm.length >= 3
    ? withLetters.filter((x) => String(x.employer || '').toLowerCase().includes(empNorm))
    : [];
  const others = withLetters.filter((x) => !sameChain.includes(x));
  const picked = [...sameChain.slice(0, 3), ...others.slice(0, 3)].slice(0, 5);

  return picked
    .map((x) => {
      const cleaned = x.coverLetter
        .replace(/^hej[^\n]*\n+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      const firstSentence = cleaned.split(/(?<=[.!?])\s+/)[0] || cleaned.slice(0, 120);
      return firstSentence.slice(0, 130);
    })
    .filter(Boolean);
}

export async function generateTailoredCoverLetter(
  job,
  profile,
  recentAppliedJobs = [],
  { cvProfile = null, customAngle = '', tweak = '' } = {}
) {
  const desc = (job.description?.text || job.description?.text_formatted || '').slice(0, 2600);
  const qaText = (profile.customQA || []).map((x) => `- ${x.q}: ${x.a}`).join('\n');
  const recentOpenings = extractRecentOpenings(recentAppliedJobs, job.employer?.name || '');
  const activeCvSummary = String(cvProfile?.cvSummary || profile.cvSummary || '').trim().slice(0, 1800);
  const activeBaseLetter = String(cvProfile?.letter || profile.letter || '').trim();

  const tweakInstructions = {
    shorter: 'EXTRA JUSTERING: Gör brevet extra kort och kärnfullt (125–160 ord, 2–3 korta stycken).',
    technical: 'EXTRA JUSTERING: Lyft fram tekniska färdigheter, verktyg, certifieringar och konkret problemlösning tydligt.',
    warmer: 'EXTRA JUSTERING: Gör tonen extra varm, personlig och kund-/teamfokuserad (fortfarande utan klyschor).',
    english: 'EXTRA JUSTERING: Skriv HELA brevet på naturlig, idiomatisk och professionell engelska.'
  };
  const tweakLine = tweakInstructions[String(tweak || '').toLowerCase()] || '';
  const angleLine = String(customAngle || '').trim()
    ? `EXTRA VINKEL FRÅN SÖKANDEN (inkludera detta naturligt i brevet): ${String(customAngle).trim().slice(0, 300)}`
    : '';

  const prompt = [
    'Skriv ett personligt, trovärdigt och naturligt personligt brev för följande jobbannons.',
    'Brevet ska låta skrivet av en vanlig, pålitlig människa på naturlig vardagssvenska (eller engelska om instruerat) — INTE som en generisk AI-mall.',
    `Språkinstruktion: ${tweak === 'english' ? 'Engelska' : profile.lang || 'Svenska'}`,
    `Ton: ${profile.tone || 'Professionell, varm och engagerad'}`,
    tweakLine,
    angleLine,
    '',
    'SÖKANDE:',
    `Namn: ${profile.name || ''}`,
    `Ort: ${profile.city || ''}`,
    `Telefon: ${profile.phone || ''}`,
    `E-post: ${profile.email || ''}`,
    `Ålder: ${profile.age || ''}, Körkort: ${profile.license || ''}, Start: ${profile.startDate || ''}`,
    `Extra anteckningar: ${profile.notes || 'Inga'}`,
    qaText ? `Sparade fakta:\n${qaText}` : '',
    '',
    activeCvSummary
      ? `SÖKANDENS CV (använd konkreta erfarenheter och styrkor härifrån — hitta aldrig på annat):\n${activeCvSummary}`
      : '',
    '',
    'GRUNDBREV (använd endast som ton- och fakta inspiration, kopiera inte rakt av):',
    activeBaseLetter,
    '',
    'JOBBANNONS:',
    `Titel: ${job.headline || ''}`,
    `Arbetsgivare: ${job.employer?.name || ''}`,
    `Ort: ${job.workplace_address?.municipality || ''}`,
    `Beskrivning:\n${desc}`,
    recentOpenings.length
      ? `\nUNDVIK UPPREPNING — sökanden har nyligen använt dessa öppningsmeningar i andra ansökningar, så börja med en HELT NY vinkel och ny meningsbyggnad:\n${recentOpenings.map((o) => `- "${o}"`).join('\n')}`
      : '',
    '',
    'STIL- & ANTI-KLYSCHAREGLER:',
    tweak === 'shorter'
      ? '- Skriv 2–3 korta, tydliga stycken (totalt 125–160 ord).'
      : '- Skriv 3 korta, tydliga stycken (totalt 160–240 ord).',
    '- Knyt konkret an till arbetsuppgifterna i annonsen och relevanta delar ur sökandens CV.',
    '- ANVÄND ALDRIG utslitna floskler/AI-klyschor som: "spindeln i nätet", "brinner för", "många bollar i luften", "med stort intresse läste jag", "jag är övertygad om att", "passar som handen i handsken", "framåtlutad", "prestigelös", "min passion för", "en spännande möjlighet", "tillföra mervärde".',
    '- Hitta INTE på erfarenheter, utbildningar eller körkort som sökanden saknar.',
    '- Returnera ENDAST själva brevet utan rubriker, markdown eller extra kommentarer.'
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  try {
    let { text, model } = await callGemini(prompt, {
      apiKey: profile.apiKey,
      expectJson: false
    });
    let cliches = detectCoverLetterCliches(text);
    // Automatic 1-pass de-cliché polish only if 2+ clichés slipped through
    if (cliches.length >= 2) {
      const polishPrompt = [
        'Skriv om följande svenska personliga brev så det låter mer jordnära, konkret och mänskligt.',
        `Ta bort dessa klyschor helt: ${cliches.map((c) => `"${c}"`).join(', ')}.`,
        'Behåll alla fakta och längden (~180–230 ord). Returnera ENDAST brevet.',
        '',
        text
      ].join('\n');
      const polished = await callGemini(polishPrompt, {
        apiKey: profile.apiKey,
        expectJson: false
      }).catch(() => null);
      if (polished?.text) {
        text = polished.text;
        cliches = detectCoverLetterCliches(text);
      }
    }
    return { text, tailored: true, model, clichesDetected: cliches, error: '' };
  } catch (err) {
    return {
      text: activeBaseLetter,
      tailored: false,
      model: null,
      clichesDetected: [],
      error: err.message
    };
  }
}

export async function extractCvTextFromPdfWithAI(pdfBuffer, profile = {}) {
  if (!pdfBuffer || !Buffer.isBuffer(pdfBuffer) || !pdfBuffer.length) {
    return { ok: false, text: '', source: 'none', error: 'Ingen giltig PDF-fil hittades.' };
  }
  const key = cleanApiKey(profile?.apiKey);
  if (key && pdfBuffer.length <= 12 * 1024 * 1024) {
    try {
      const prompt = [
        'Extrahera all relevant CV-text från denna PDF som ren, strukturerad vanlig text (utan markdown-stjärnor eller extra kommentarer).',
        'Behåll exakta arbetsgivare, roller, årtal, utbildningar, språk, körkort och färdigheter på originalspråket.',
        'Formatera tydligt med enkla avsnittsrubriker (t.ex. PROFIL, ARBETSLIVSERFARENHET, UTBILDNING, KOMPETENSER & SPRÅK).'
      ].join('\n');
      const { text, model } = await callGemini(prompt, {
        apiKey: key,
        expectJson: false,
        inlineData: { mimeType: 'application/pdf', data: pdfBuffer.toString('base64') }
      });
      if (text && text.trim().length >= 30) {
        return { ok: true, text: text.trim(), source: model || 'gemini', error: '' };
      }
    } catch {
      // Fall back to lightweight local stream parser below
    }
  }

  const fallbackText = extractTextFromPdfBufferFallback(pdfBuffer);
  if (fallbackText && fallbackText.length >= 25) {
    return { ok: true, text: fallbackText, source: 'local-pdf', error: '' };
  }
  return {
    ok: false,
    text: '',
    source: 'none',
    error: key
      ? 'Kunde inte extrahera text ur PDF-filen.'
      : 'Lägg in din Gemini API-nyckel för att läsa in designade PDF-CV:n automatiskt.'
  };
}

export async function generateInterviewPrepWithAI(appliedItem, profile = {}) {
  const key = cleanApiKey(profile?.apiKey);
  if (!key) {
    throw new Error('Ingen Gemini API-nyckel angiven.');
  }
  const prompt = [
    'Du är en erfaren svensk rekryterings- och intervjucoach. Skapa en konkret, praktisk intervjuförberedelse inför följande tjänst.',
    '',
    `TJÄNST: ${appliedItem?.headline || ''}`,
    `ARBETSGIVARE: ${appliedItem?.employer || ''}`,
    `ORT: ${appliedItem?.municipality || ''}`,
    appliedItem?.pendingTest ? 'OBS: Arbetsgivaren har även ett webbtest/utvärdering kopplat till ansökan — ge 2 korta tips inför det!' : '',
    '',
    appliedItem?.jobDescription ? `ANNONSTEXT:\n${String(appliedItem.jobDescription).slice(0, 1800)}` : '',
    '',
    appliedItem?.coverLetter ? `PERSONLIGT BREV SOM SKICKADES:\n${String(appliedItem.coverLetter).slice(0, 1500)}` : '',
    '',
    `SÖKANDENS CV & FAKTA (${profile.license || 'Inget körkort'}, start: ${profile.startDate || 'Omgående'}):\n${String(profile.cvSummary || '').slice(0, 1500)}`,
    '',
    'STRUKTUR (på naturlig svenska, ren läsbar text utan markdown-tabeller):',
    '1. KORT ÖVERBLICK — vad arbetsgivaren sannolikt letar efter mest i denna roll (3 punkter).',
    '2. 5 TROLIGA INTERVJUFRÅGOR & FÖRSLAG PÅ SVAR — konkret anpassade till sökandens verkliga CV (hitta aldrig på erfarenhet).',
    '3. MÖJLIGA FÖLJD- ELLER KUGGFRÅGOR — t.ex. luckor, pendlingsväg, skift eller erfarenhet och hur man svarar lugnt och ärligt.',
    '4. 3 SMARTA FRÅGOR DU KAN STÄLLA TILL INTERVJUAREN — som visar genuint intresse.',
    '5. SNABB CHECKLISTA INFÖR SAMTALET (2–3 korta punkter).'
  ]
    .filter(Boolean)
    .join('\n');

  const { text, model } = await callGemini(prompt, {
    apiKey: key,
    expectJson: false
  });
  return { prepText: text.trim(), model };
}

export async function analyzeJobMatchWithAI(job, profile = {}, { cvProfile = null } = {}) {
  const key = cleanApiKey(profile?.apiKey);
  if (!key) throw new Error('Ingen Gemini API-nyckel angiven.');

  const cvText = String(cvProfile?.cvSummary || profile.cvSummary || '').slice(0, 1800);
  const desc = String(job?.description?.text || job?.description?.text_formatted || '').slice(0, 2600);
  const prompt = [
    'Du är en ärlig svensk rekryteringsrådgivare. Analysera exakt hur väl sökandens CV matchar jobbannonsen.',
    `Sökande: ${profile.city || ''}, Körkort: ${profile.license || 'Inget körkort'}, Truckkort: ${profile.forklift || 'Inget truckkort'}, Start: ${profile.startDate || 'Omgående'}.`,
    `VALT CV (${cvProfile?.name || 'Standard-CV'}):\n${cvText}`,
    '',
    `JOBBANNONS: ${job?.headline || ''} hos ${job?.employer?.name || ''} (${job?.workplace_address?.municipality || ''})`,
    `Körkort krävs (API): ${job?.driving_license_required ? 'Ja' : 'Ej markerat'}`,
    `BESKRIVNING:\n${desc}`,
    '',
    'Returnera ENDAST JSON på formatet:',
    '{"score":82,"summary":"Kort ärlig sammanfattning på 1–2 meningar","matchingSkills":["Styrka 1","Styrka 2"],"missingSkills":["Saknat krav/önskemål 1"],"angles":["Konkret vinkel att lyfta i brevet/intervjun 1","Konkret vinkel 2"]}'
  ].join('\n');

  const schema = {
    type: 'OBJECT',
    properties: {
      score: { type: 'INTEGER' },
      summary: { type: 'STRING' },
      matchingSkills: { type: 'ARRAY', items: { type: 'STRING' } },
      missingSkills: { type: 'ARRAY', items: { type: 'STRING' } },
      angles: { type: 'ARRAY', items: { type: 'STRING' } }
    },
    required: ['score', 'summary', 'matchingSkills', 'missingSkills', 'angles']
  };

  let parsed = null;
  let model = null;
  try {
    const res = await callGemini(prompt, { apiKey: key, expectJson: true, responseSchema: schema });
    parsed = parseGeminiJson(res.text);
    model = res.model;
  } catch {
    const res = await callGemini(prompt, { apiKey: key, expectJson: true });
    parsed = parseGeminiJson(res.text);
    model = res.model;
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Kunde inte tolka matchningsanalysen från Gemini.');
  }
  return {
    score: Math.max(0, Math.min(100, Math.round(Number(parsed.score) || 0))),
    summary: String(parsed.summary || '').trim(),
    matchingSkills: (Array.isArray(parsed.matchingSkills) ? parsed.matchingSkills : []).map(String).slice(0, 8),
    missingSkills: (Array.isArray(parsed.missingSkills) ? parsed.missingSkills : []).map(String).slice(0, 6),
    angles: (Array.isArray(parsed.angles) ? parsed.angles : []).map(String).slice(0, 4),
    cvProfileName: cvProfile?.name || 'Standard-CV',
    model
  };
}

export async function generateFollowUpEmailWithAI(appliedItem, profile = {}) {
  const key = cleanApiKey(profile?.apiKey);
  if (!key) throw new Error('Ingen Gemini API-nyckel angiven.');

  const primaryContact = Array.isArray(appliedItem?.contacts) && appliedItem.contacts.length ? appliedItem.contacts[0] : null;
  const recruiterName = primaryContact?.name || '';
  const appliedDate = appliedItem?.appliedAt ? String(appliedItem.appliedAt).slice(0, 10) : 'nyligen';

  const prompt = [
    'Skriv ett kort, artigt och naturligt svenskt uppföljningsmejl på en skickad jobbansökan (max 90–120 ord, inte påträngande, inga AI-klyschor).',
    `Sökande: ${profile.name || ''}, Telefon: ${profile.phone || ''}, E-post: ${profile.email || ''}`,
    `Tjänst: ${appliedItem?.headline || ''}`,
    `Arbetsgivare: ${appliedItem?.employer || ''}`,
    `Skickad datum: ${appliedDate}`,
    recruiterName ? `Kontaktperson: ${recruiterName}` : '',
    'Returnera ENDAST JSON: {"subject":"Kort tydlig ämnesrad","body":"Själva mejlet inklusive hälsningsfras och signatur"}'
  ]
    .filter(Boolean)
    .join('\n');

  const schema = {
    type: 'OBJECT',
    properties: {
      subject: { type: 'STRING' },
      body: { type: 'STRING' }
    },
    required: ['subject', 'body']
  };

  let parsed = null;
  let model = null;
  try {
    const res = await callGemini(prompt, { apiKey: key, expectJson: true, responseSchema: schema });
    parsed = parseGeminiJson(res.text);
    model = res.model;
  } catch {
    const res = await callGemini(prompt, { apiKey: key, expectJson: true });
    parsed = parseGeminiJson(res.text);
    model = res.model;
  }
  return {
    subject: String(parsed?.subject || `Uppföljning: ${appliedItem?.headline || 'Min ansökan'}`).trim(),
    body: String(parsed?.body || '').trim(),
    to: primaryContact?.email || '',
    contactName: recruiterName,
    model
  };
}

function buildCombinedCvContext(profile, primaryCap = 1000) {
  const parts = [];
  const mainCv = String(profile?.cvSummary || profile?.letter || '').trim().slice(0, primaryCap);
  if (mainCv) parts.push(`Huvud-CV:\n${mainCv}`);
  const extras = Array.isArray(profile?.cvProfiles) ? profile.cvProfiles : [];
  for (const cp of extras.slice(0, 3)) {
    if (!cp || !cp.name) continue;
    const kw = Array.isArray(cp.keywords) ? cp.keywords.slice(0, 10).join(', ') : String(cp.keywords || '');
    const text = String(cp.cvSummary || '').trim().slice(0, 800);
    if (text) {
      parts.push(`Extra CV-profil "${cp.name}" (används automatiskt för roller inom: ${kw || cp.name}):\n${text}`);
    }
  }
  return parts.join('\n\n');
}

export async function rankJobsWithAI(jobs, profile) {
  const compactAds = jobs.slice(0, 25).map((j) => ({
    id: j.id,
    title: j.headline,
    employer: j.employer?.name || '',
    city: j.workplace_address?.municipality || '',
    snippet: (j.description?.text || j.description?.text_formatted || '').slice(0, 320)
  }));

  const cvSummary = buildCombinedCvContext(profile, 1000);
  const prompt = [
    'Du är en svensk karriärcoach. Välj ut de 8 BÄSTA jobben för sökanden baserat på alla tillgängliga CV-profiler ovan.',
    `Sökande: ${profile.name || ''}, ${profile.age || ''} år, ${profile.city || ''}, Körkort: ${profile.license || ''}, Erfarenhet sälj/service: ${profile.salesServiceExp || ''}.`,
    `CV-sammanfattning:\n${cvSummary}`,
    `Annonser (JSON):\n${JSON.stringify(compactAds)}`,
    'Returnera ENDAST en JSON-array med max 8 objekt på formatet: [{"id":"...","score":92,"reason":"Kort motivering på svenska"}]'
  ].join('\n\n');

  const { text, model } = await callGemini(prompt, {
    apiKey: profile.apiKey,
    expectJson: true
  });
  const parsed = parseGeminiJson(text);
  if (!Array.isArray(parsed)) {
    throw new Error('Gemini returnerade inget giltigt matchningsresultat.');
  }
  return { ranked: parsed, model };
}

export function normalizeBatchJobScores(parsed) {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.scores)
      ? parsed.scores
      : [];
  const seen = new Set();
  const scores = [];
  for (const item of list) {
    if (!item || item.id === undefined || item.id === null) continue;
    const id = String(item.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const num = Math.max(0, Math.min(100, Math.round(Number(item.score) || 0)));
    scores.push({
      id,
      score: num,
      reason: String(item.reason || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    });
  }
  return scores;
}

export async function scoreBatchJobsWithAI(jobs, profile) {
  if (!Array.isArray(jobs) || !jobs.length) {
    return { scores: [], model: null, error: '' };
  }
  const key = cleanApiKey(profile?.apiKey);
  if (!key) {
    return { scores: [], model: null, error: 'Ingen Gemini API-nyckel angiven.' };
  }

  const compact = jobs.slice(0, 25).map((j) => ({
    id: String(j.id),
    title: j.headline || '',
    employer: j.employer?.name || '',
    city: j.workplace_address?.municipality || '',
    distanceKm: typeof j._distanceKm === 'number' ? j._distanceKm : null,
    drivingLicenseRequired: !!j.driving_license_required,
    snippet: (j.description?.text || j.description?.text_formatted || '').slice(0, 280)
  }));

  const cvSummary = buildCombinedCvContext(profile, 950);
  const prompt = [
    'Du är en realistisk svensk jobbmatchare. Bedöm hur väl varje jobb passar sökanden på en skala 0–100 (räkna med både huvud-CV och eventuella extra CV-profiler nedan).',
    `Sökande: ${profile.age || ''} år, Bostadsort: ${profile.city || ''}, Körkort: ${profile.license || 'Inget körkort'}, Truckkort: ${profile.forklift || 'Inget truckkort'}, Sälj/service: ${profile.salesServiceExp || ''}, Dagligvaruhandel: ${profile.groceryExp || ''}, Start: ${profile.startDate || 'Omgående'}.`,
    `CV:\n${cvSummary}`,
    '',
    'BETYGSREGLER:',
    '- 80–100: Mycket bra matchning mot CV, inga saknade krav (körkort/utbildning/erfarenhet).',
    '- 60–79: Rimlig matchning men viss osäkerhet (t.ex. önskvärd erfarenhet eller lite längre pendlingsavstånd).',
    '- 0–59: Dålig matchning (kräver körkort/truckkort/högskoleutbildning/senior erfarenhet som saknas, eller helt fel bransch).',
    '- Returnera en bedömning för VARJE jobb-ID i listan med kort svensk motivering (max 12 ord).',
    '- Returnera ENDAST en JSON-array på formatet: [{"id":"...","score":85,"reason":"Kort motivering på svenska"}]',
    '',
    `JOBB (JSON):\n${JSON.stringify(compact)}`
  ].join('\n');

  const schema = {
    type: 'ARRAY',
    items: {
      type: 'OBJECT',
      properties: {
        id: { type: 'STRING' },
        score: { type: 'INTEGER' },
        reason: { type: 'STRING' }
      },
      required: ['id', 'score', 'reason']
    }
  };

  try {
    const { text, model } = await callGemini(prompt, {
      apiKey: key,
      expectJson: true,
      responseSchema: schema
    });
    const parsed = parseGeminiJson(text);
    return { scores: normalizeBatchJobScores(parsed), model, error: '' };
  } catch (err) {
    // Retry once without schema in case a fallback model rejects responseSchema
    try {
      const { text, model } = await callGemini(prompt, { apiKey: key, expectJson: true });
      const parsed = parseGeminiJson(text);
      return { scores: normalizeBatchJobScores(parsed), model, error: '' };
    } catch (retryErr) {
      return { scores: [], model: null, error: retryErr.message || err.message };
    }
  }
}

export async function scanMissingQuestionsWithAI(
  ads,
  profile,
  { targetCount = 24, dismissed = [], liveQuestions = [] } = {}
) {
  const sampleCount = Math.min(140, Math.max(40, ads.length));
  const sampleSummary = ads
    .slice(0, sampleCount)
    .map((j) => {
      const emp = j.employer?.name ? ` (${j.employer.name})` : '';
      const occ = j.occupation?.label ? ` [${j.occupation.label}]` : '';
      const snippet = (j.description?.text || '').replace(/\s+/g, ' ').slice(0, 140);
      return `- ${j.headline}${emp}${occ}: ${snippet}`;
    })
    .join('\n');

  const knownQA = (profile.customQA || []).map((x) => `${x.q} = ${x.a}`).join('; ');
  const dismissedList = (Array.isArray(dismissed) ? dismissed : []).slice(0, 40).join('; ');
  const liveList = (Array.isArray(liveQuestions) ? liveQuestions : [])
    .map((q) => q.question || '')
    .filter(Boolean)
    .slice(0, 35)
    .join('; ');

  const wantedMin = Math.max(10, Math.min(28, Number(targetCount) || 20));
  const wantedMax = Math.min(32, wantedMin + 5);

  const prompt = [
    'Du tränar en automatisk jobbansökningsbot för svenska jobb (butik, service, hotell, restaurang, lager, logistik, kundtjänst, administration).',
    `Redan kända fakta om sökanden: Ålder ${profile.age || ''}, Ort: ${profile.city || ''}, Körkort: ${profile.license || ''}, Truckkort: ${profile.forklift || ''}, Arbetstillstånd: ${profile.workPermit || ''}, Start: ${profile.startDate || ''}, Sälj/service: ${profile.salesServiceExp || ''}, Dagligvaruhandel: ${profile.groceryExp || ''}.`,
    knownQA ? `Redan sparade Q&A (upprepa INTE dessa):\n${knownQA.slice(0, 3500)}` : '',
    dismissedList ? `Frågor användaren valt att hoppa över (upprepa INTE dessa):\n${dismissedList.slice(0, 1500)}` : '',
    liveList ? `Frågor som redan hittades i riktiga formulär (upprepa INTE dessa):\n${liveList.slice(0, 1500)}` : '',
    `Exempel på ${ads.length} aktuella jobbannonser:\n${sampleSummary.slice(0, 13000)}`,
    '',
    `UPPGIFT: Identifiera ${wantedMin}–${wantedMax} konkreta, återkommande kontrollfrågor som svenska ATS-formulär (Teamtailor, Axfood, ICA, Coop, ReachMee, Jobylon, Varbi) brukar ställa för dessa roller och som INTE redan är besvarade ovan.`,
    'Gruppera varje fråga i exakt en av dessa 4 kategorier:',
    '- "Skift & Tillgänglighet"',
    '- "Krav & Behörigheter"',
    '- "Erfarenhet & Verktyg"',
    '- "Praktiskt & Pendling"',
    'För varje fråga: ange 2–4 korta svarsalternativ i "quickOptions" (t.ex. ["Ja","Nej"] eller ["Heltid","Deltid","Flexibel"]), ett sanningsenligt "suggestedAnswer" baserat på sökandens profil, och sätt "jobSpecific": true om svaret beror på vilket företag/ort jobbet gäller (t.ex. boende på annan ort eller specifik butik).',
    'Returnera ENDAST en JSON-array: [{"question":"...","category":"...","suggestedAnswer":"...","quickOptions":["Ja","Nej"],"jobSpecific":false}]'
  ]
    .filter(Boolean)
    .join('\n\n');

  const schema = {
    type: 'ARRAY',
    items: {
      type: 'OBJECT',
      properties: {
        question: { type: 'STRING' },
        category: { type: 'STRING' },
        suggestedAnswer: { type: 'STRING' },
        quickOptions: { type: 'ARRAY', items: { type: 'STRING' } },
        jobSpecific: { type: 'BOOLEAN' }
      },
      required: ['question', 'category', 'suggestedAnswer', 'quickOptions', 'jobSpecific']
    }
  };

  let parsed = null;
  let model = null;
  try {
    const res = await callGemini(prompt, { apiKey: profile.apiKey, expectJson: true, responseSchema: schema });
    parsed = parseGeminiJson(res.text);
    model = res.model;
  } catch {
    const res = await callGemini(prompt, { apiKey: profile.apiKey, expectJson: true });
    parsed = parseGeminiJson(res.text);
    model = res.model;
  }

  if (!Array.isArray(parsed)) {
    throw new Error('Gemini returnerade inga giltiga frågor.');
  }
  const validCats = new Set([
    'Skift & Tillgänglighet',
    'Krav & Behörigheter',
    'Erfarenhet & Verktyg',
    'Praktiskt & Pendling'
  ]);
  const questions = parsed
    .filter((x) => x && String(x.question || '').trim().length >= 5)
    .map((x) => ({
      question: String(x.question).trim().slice(0, 200),
      category: validCats.has(x.category) ? x.category : 'Praktiskt & Pendling',
      suggestedAnswer: String(x.suggestedAnswer || '').trim().slice(0, 140),
      quickOptions: Array.isArray(x.quickOptions)
        ? x.quickOptions.map((o) => String(o || '').trim()).filter(Boolean).slice(0, 5)
        : ['Ja', 'Nej'],
      jobSpecific: !!x.jobSpecific,
      source: 'ad-scan'
    }));

  return { questions, model };
}

export function normalizeAiFormAnswers(rawAnswers, questions = []) {
  const byId = new Map();
  const qMap = new Map((questions || []).map((q) => [q.id, q]));

  for (const item of Array.isArray(rawAnswers) ? rawAnswers : []) {
    if (!item || !item.id || !qMap.has(item.id)) continue;
    const q = qMap.get(item.id);
    const maxOpt = Array.isArray(q.options) ? q.options.length : 0;
    const status = String(item.status || '').toLowerCase() === 'answered' ? 'answered' : 'unknown';

    let selectedOptionIndices = [];
    if (Array.isArray(item.selectedOptionIndices)) {
      selectedOptionIndices = [
        ...new Set(
          item.selectedOptionIndices
            .map((n) => Number(n))
            .filter((n) => Number.isInteger(n) && n >= 0 && n < maxOpt)
        )
      ];
    } else if (Number.isInteger(Number(item.selectedOptionIndex))) {
      const idx = Number(item.selectedOptionIndex);
      if (idx >= 0 && idx < maxOpt) selectedOptionIndices = [idx];
    }

    const textValue = typeof item.textValue === 'string' ? item.textValue.trim() : '';

    // Enforce single-selection on radio/select, allow multi on checkbox-group
    if ((q.type === 'radio' || q.type === 'select') && selectedOptionIndices.length > 1) {
      selectedOptionIndices = [selectedOptionIndices[0]];
    }

    const hasValidAnswer =
      status === 'answered' &&
      ((maxOpt > 0 && selectedOptionIndices.length > 0) || (maxOpt === 0 && textValue.length > 0));

    byId.set(item.id, {
      id: item.id,
      status: hasValidAnswer ? 'answered' : 'unknown',
      selectedOptionIndices: hasValidAnswer ? selectedOptionIndices : [],
      textValue: hasValidAnswer ? textValue : '',
      reason: String(item.reason || '').slice(0, 200)
    });
  }

  return byId;
}

export async function solveFormQuestionsWithAI(questions, jobContext = {}, profile = {}) {
  if (!Array.isArray(questions) || !questions.length) {
    return { answers: new Map(), model: null, error: '' };
  }
  const key = cleanApiKey(profile.apiKey);
  if (!key) {
    return { answers: new Map(), model: null, error: 'Ingen Gemini API-nyckel konfigurerad.' };
  }

  const compactQuestions = questions.slice(0, 25).map((q) => ({
    id: q.id,
    type: q.type,
    required: !!q.required,
    question: String(q.question || '').slice(0, 280),
    options: Array.isArray(q.options) ? q.options.slice(0, 20) : []
  }));

  const qaLines = (profile.customQA || []).map((x) => `- ${x.q}: ${x.a}`).join('\n');
  const prompt = [
    'Du hjälper en jobbansökningsbot att besvara kontrollfrågor i ett svenskt/engelskt ansökningsformulär SANNINGSENLIGT utifrån kandidatens profil.',
    '',
    'JOBB:',
    `Titel: ${jobContext.jobTitle || ''}`,
    `Arbetsgivare: ${jobContext.employer || ''}`,
    `Arbetsort: ${jobContext.jobCity || ''}`,
    '',
    'KANDIDATENS PROFIL & FAKTA:',
    `Ålder: ${profile.age || 'okänd'}`,
    `Bostadsort: ${profile.city || 'okänd'}`,
    `Körkort: ${profile.license || 'Inget körkort'}`,
    `Truckkort: ${profile.forklift || 'Inget truckkort'}`,
    `Arbetstillstånd i Sverige: ${profile.workPermit || 'Ja'}`,
    `Startdatum / Tillgänglighet: ${profile.startDate || 'Omgående'}`,
    `Löneanspråk: ${profile.salary || 'Enligt kollektivavtal'}`,
    `Sälj/service-erfarenhet: ${profile.salesServiceExp || ''}`,
    `Dagligvaruhandel-erfarenhet: ${profile.groceryExp || ''}`,
    `Skift: Tidig morgon=${profile.shiftEarlyMorning || 'Ja'}, Dag=${profile.shiftDaytime || 'Ja'}, Kväll=${profile.shiftEvening || 'Ja'}, Helg=${profile.shiftWeekend || 'Ja'}`,
    `Tidigare arbetat hos Axfood: ${profile.axfoodWorkedBefore || 'Nej'}, Idag: ${profile.axfoodWorkingNow || 'Nej'}`,
    `Extra anteckningar: ${profile.notes || 'Inga'}`,
    qaLines ? `Sparade Q&A (högsta prioritet):\n${qaLines}` : '',
    `CV-sammanfattning:\n${String(profile.cvSummary || '').slice(0, 1200)}`,
    '',
    'REGLER (MYCKET VIKTIGA):',
    '1. Svara ENDAST med status "answered" om svaret tydligt framgår eller logiskt kan härledas från profilen ovan:',
    '   - Åldersgrupper: jämför kandidatens ålder (t.ex. 23 år -> "20 år eller äldre", INTE "Under 18 år").',
    '   - Arbetsperioder / tillgänglighet (checkbox-group): om kandidaten kan börja "Omgående" och är flexibel, välj alla rimliga sommar-/arbetsperioder (t.ex. alla period-alternativ i checkbox-group, eller bredaste perioden i radio).',
    '   - Språk: svara sanningsenligt enligt CV (svenska/engelska).',
    '   - Boende på arbetsorten: om kandidatens bostadsort matchar arbetsorten (eller samma kommun), svara Ja. Om arbetsorten är en ANNAN stad/ort långt bort och boende där INTE nämns i profil/Q&A, sätt status "unknown" — hitta INTE på att kandidaten har boende där.',
    '   - Hitta ALDRIG på körkort, truckkort, yrkesbevis, högskoleexamen eller specialerfarenhet som saknas i profilen.',
    '2. För "radio" och "select": returnera EXAKT ett index i selectedOptionIndices (0-baserat mot options-listan).',
    '3. För "checkbox-group": returnera ett eller flera index i selectedOptionIndices.',
    '4. För "text", "number" eller "textarea" (options är tom): fyll i kort, tydligt svar i textValue.',
    '5. Om frågan inte kan besvaras säkert och sanningsenligt: sätt status "unknown" och förklara kort i reason.',
    '',
    `FRÅGOR (JSON):\n${JSON.stringify(compactQuestions)}`,
    '',
    'Returnera ENDAST en JSON-array på formatet:',
    '[{"id":"q_0","status":"answered","selectedOptionIndices":[0],"textValue":"","reason":"kort motivering"}]'
  ].join('\n');

  const formAnswerSchema = {
    type: 'ARRAY',
    items: {
      type: 'OBJECT',
      properties: {
        id: { type: 'STRING' },
        status: { type: 'STRING', enum: ['answered', 'unknown'] },
        selectedOptionIndices: { type: 'ARRAY', items: { type: 'INTEGER' } },
        textValue: { type: 'STRING' },
        reason: { type: 'STRING' }
      },
      required: ['id', 'status', 'selectedOptionIndices', 'textValue', 'reason']
    }
  };

  try {
    const { text, model } = await callGemini(prompt, {
      apiKey: key,
      expectJson: true,
      responseSchema: formAnswerSchema
    });
    const parsed = parseGeminiJson(text);
    const answers = normalizeAiFormAnswers(parsed, compactQuestions);
    return { answers, model, error: '' };
  } catch (err) {
    // Retry once without schema in case a fallback model doesn't support responseSchema
    try {
      const { text, model } = await callGemini(prompt, { apiKey: key, expectJson: true });
      const parsed = parseGeminiJson(text);
      const answers = normalizeAiFormAnswers(parsed, compactQuestions);
      return { answers, model, error: '' };
    } catch (retryErr) {
      return { answers: new Map(), model: null, error: retryErr.message || err.message };
    }
  }
}
