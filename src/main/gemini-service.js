// Hardened Gemini AI Service — runs in main process (no CORS issues, API key stays private)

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

export function parseGeminiJson(text) {
  const cleaned = String(text || '').trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : cleaned;

  try {
    return JSON.parse(candidate);
  } catch {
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
        return JSON.parse(candidate.slice(start, end + 1));
      }
    }
    throw new Error('Kunde inte tolka JSON-svaret från Gemini.');
  }
}

async function sendGenerateContent(prompt, expectJson, apiKey, modelName, useHeader) {
  const baseUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
  const url = useHeader ? baseUrl : `${baseUrl}?key=${encodeURIComponent(apiKey)}`;
  const headers = { 'Content-Type': 'application/json' };
  if (useHeader) headers['x-goog-api-key'] = apiKey;

  const body = { contents: [{ parts: [{ text: prompt }] }] };
  if (expectJson) {
    body.generationConfig = { responseMimeType: 'application/json' };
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

export async function callGemini(prompt, { apiKey, expectJson = false } = {}) {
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
      const text = await sendGenerateContent(prompt, expectJson, key, model, useHeaderPrimary);
      cachedWorkingModel = model;
      return { text, model };
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
      if (err.status === 401 || err.status === 403) {
        // Try alternate auth mode once before failing
        try {
          const textAlt = await sendGenerateContent(prompt, expectJson, key, model, !useHeaderPrimary);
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
      const text = await sendGenerateContent(prompt, expectJson, key, liveModel, useHeaderPrimary);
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

export async function generateTailoredCoverLetter(job, profile) {
  const desc = (job.description?.text || job.description?.text_formatted || '').slice(0, 2600);
  const qaText = (profile.customQA || []).map((x) => `- ${x.q}: ${x.a}`).join('\n');

  const prompt = [
    'Skriv ett personligt, trovärdigt och naturligt personligt brev för följande jobbannons.',
    `Språkinstruktion: ${profile.lang || 'Svenska'}`,
    `Ton: ${profile.tone || 'Professionell, varm och engagerad'}`,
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
    'GRUNDBREV:',
    profile.letter || '',
    '',
    'JOBBANNONS:',
    `Titel: ${job.headline || ''}`,
    `Arbetsgivare: ${job.employer?.name || ''}`,
    `Ort: ${job.workplace_address?.municipality || ''}`,
    `Beskrivning:\n${desc}`,
    '',
    'REGLER:',
    '- Skriv max 250–320 ord.',
    '- Hitta INTE på erfarenheter, utbildningar eller körkort som sökanden saknar.',
    '- Returnera ENDAST själva brevet utan rubriker, markdown eller extra kommentarer.'
  ].join('\n');

  try {
    const { text, model } = await callGemini(prompt, {
      apiKey: profile.apiKey,
      expectJson: false
    });
    return { text, tailored: true, model, error: '' };
  } catch (err) {
    return {
      text: profile.letter || '',
      tailored: false,
      model: null,
      error: err.message
    };
  }
}

export async function rankJobsWithAI(jobs, profile) {
  const compactAds = jobs.slice(0, 25).map((j) => ({
    id: j.id,
    title: j.headline,
    employer: j.employer?.name || '',
    city: j.workplace_address?.municipality || '',
    snippet: (j.description?.text || j.description?.text_formatted || '').slice(0, 320)
  }));

  const cvSummary = (profile.cvSummary || profile.letter || '').slice(0, 1000);
  const prompt = [
    'Du är en svensk karriärcoach. Välj ut de 8 BÄSTA jobben för sökanden baserat på CV och profil.',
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

export async function scanMissingQuestionsWithAI(ads, profile) {
  const sampleSummary = ads
    .slice(0, 60)
    .map((j) => `${j.headline}: ${(j.description?.text || '').slice(0, 180)}`)
    .join('\n');
  const knownQA = (profile.customQA || []).map((x) => `${x.q} = ${x.a}`).join('; ');

  const prompt = [
    'Du tränar en automatisk jobbansökningsbot för svenska jobb (butik, service, hotell, lager, kundservice).',
    `Redan kända fakta om sökanden: Ålder ${profile.age || ''}, Körkort: ${profile.license || ''}, Truckkort: ${profile.forklift || ''}, Arbetstillstånd: ${profile.workPermit || ''}, Start: ${profile.startDate || ''}, Sälj/service: ${profile.salesServiceExp || ''}, Dagligvaruhandel: ${profile.groceryExp || ''}, Sparade Q&A: ${knownQA}.`,
    `Exempel på ${ads.length} aktuella jobbannonser:\n${sampleSummary.slice(0, 6500)}`,
    'Identifiera 8–10 vanliga kontrollfrågor i svenska ansökningsformulär som INTE redan är besvarade ovan (t.ex. belastningsregister, kassavana, språk, referenser, fysiskt arbete, kväll/natt, sysselsättningsgrad).',
    'Returnera ENDAST en JSON-array med objekt: [{"question":"Frågan på svenska","suggestedAnswer":"Förslag på kort svar"}]'
  ].join('\n\n');

  const { text, model } = await callGemini(prompt, {
    apiKey: profile.apiKey,
    expectJson: true
  });
  const parsed = parseGeminiJson(text);
  if (!Array.isArray(parsed)) {
    throw new Error('Gemini returnerade inga giltiga frågor.');
  }
  return { questions: parsed, model };
}
