// PlatsSök AI — Hardened Auto-Apply Engine v4.6 (Playwright + Custom ARIA Dropdowns + Multi-Step Wizard + Handover + ATS Sessions)
// Features:
// - Automatic browser fallback: Playwright Chromium -> Microsoft Edge -> Google Chrome
// - Single-flight run lock + instant user cancellation
// - Live step streaming to the desktop UI
// - Smart file-input label matching (CV vs Cover Letter), uploaded before contact fields
// - Modern ARIA / React-Select / Workday / Jobylon custom combobox & listbox solver
// - Multi-step ATS wizard navigation (Nästa / Fortsätt / Next / Continue, up to 5 steps)
// - Interactive Handover mode ("Fyll i & låt mig slutföra") — pre-fills visible browser without timeout
// - One-click saved ATS login sessions (Varbi, ReachMee, ICA, Coop, Axfood, etc.)
// - Deterministic rules + customQA matching across radios, checkbox groups, native selects & custom comboboxes
// - Hybrid Gemini AI form solver for multi-choice radios, multi-select checkbox groups, dropdowns & text fields
// - Safe stop before Submit when required questions remain genuinely unanswerable
// - Question-level validation error extraction & sanitized DOM diagnostics for Antigravity triage

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { chromium } from 'playwright';
import { createFormattedPdfBuffer } from './pdf-generator.js';

export const ENGINE_VERSION = '4.14';
const JOB_TIMEOUT_MS = 60000;
const MAX_WIZARD_STEPS = 5;
const CONFIRM_RX =
  /tack för din ansökan|ansökan är skickad|din ansökan är inskickad|ansökan har skickats|din ansökan har skickats|ansökan har nu skickats|ansökan mottagen|din ansökan har mottagits|din ansökan har registrerats|vi har tagit emot din ansökan|du har redan sökt|thank you for applying|your application has been sent|application submitted|application received|already applied/i;
const PENDING_TEST_RX =
  /väntande utvärdering|genomför\s+test|slutföra utvärderingen|slutför\s+(ditt|dina|ett)?\s*test|arbetspsykologisk|personlighetstest|färdighetstest|pending assessment|complete\s+(your|the)?\s*assessment|take\s+(your|the)?\s*test/i;

export function detectPendingAssessment(text) {
  return PENDING_TEST_RX.test(String(text || ''));
}
const WIZARD_NEXT_RX = /^(nästa(\s+steg)?|fortsätt|gå\s+vidare|vidare|next(\s+step)?|continue|proceed)$/i;
const SUBMIT_TEXT_RX =
  /^(skicka(\s+in)?(\s+ansökan)?|sök\s+tjänsten|slutför(\s+ansökan)?|spara\s+och\s+ansök|ansök(\s+nu)?|submit(\s+application)?|apply(\s+now)?)$/i;

export function normalizePhoneForRetry(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  const compact = raw.replace(/[\s\-().]/g, '');
  if (/^07\d{8}$/.test(compact)) {
    return `+46${compact.slice(1)}`;
  }
  if (/^0\d{7,10}$/.test(compact)) {
    return `+46${compact.slice(1)}`;
  }
  if (/^(?:\+46|0046)7\d{8}$/.test(compact)) {
    return `0${compact.replace(/^(?:\+46|0046)/, '')}`;
  }
  return compact;
}

export function makeShortName(fullName) {
  const parts = String(fullName || 'Kandidat').trim().split(/\s+/);
  const first = (parts[0] || 'Kandidat')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]/g, '') || 'Kandidat';
  const lastInit = ((parts[1] || 'A')[0] || 'A')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]/g, '') || 'A';
  return `${first}_${lastInit}`;
}

export function isTrackerFrameUrl(url) {
  const u = String(url || '').toLowerCase();
  if (!u || u === 'about:blank') return false;
  return /(googletagmanager|doubleclick|facebook\.com|recaptcha|hcaptcha|turnstile|cookiebot|intercom|hubspot|hotjar|youtube\.com|vimeo\.com|google\.com\/maps|clarity\.ms|tiktok|linkedin\.com\/px)/i.test(
    u
  );
}

// Pure screening-question helpers (directly unit-tested!)
function escapeRx(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWholePhrase(haystack, needle) {
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  const rx = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRx(needle)}(?![\\p{L}\\p{N}])`, 'u');
  return rx.test(haystack);
}

export function isNegativeFact(val) {
  const v = String(val || '').toLowerCase().trim();
  return !v || /\b(inget|ingen|nej|saknar|none|no)\b/i.test(v);
}

export function parseBooleanAnswer(text) {
  const t = String(text || '')
    .toLowerCase()
    .replace(/^[*"'«»(\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  if (/^(nej|no|false)(?:$|[\s,.;:!–—\-/])/i.test(t)) return 'nej';
  if (/^(ja|yes|true)(?:$|[\s,.;:!–—\-/])/i.test(t)) return 'ja';
  if (
    /^(inget|ingen|inte|saknar|none)(?:$|[\s,.;:!–—\-/])/i.test(t) ||
    /^jag\s+(har\s+(inte|inget|ingen)|saknar|kan\s+inte|vill\s+inte|är\s+inte)\b/i.test(t)
  ) {
    return 'nej';
  }
  return null;
}

function isBooleanOption(optText, wanted) {
  const t = String(optText || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (wanted === 'ja') return /^(ja|yes)(?:$|[\s,.;:!–—\-/])/i.test(t);
  if (wanted === 'nej') return /^(nej|no)(?:$|[\s,.;:!–—\-/])/i.test(t);
  return false;
}

function decideAuthoritativeFactBoolean(questionText, payload) {
  const q = String(questionText || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const f = payload?.facts || {};
  const hasLicenseFact = Object.prototype.hasOwnProperty.call(f, 'license');
  const hasForkliftFact = Object.prototype.hasOwnProperty.call(f, 'forklift');

  const asksLicense =
    q.includes('körkort') ||
    q.includes('driving license') ||
    q.includes('driving licence');
  const asksOwnCar = q.includes('egen bil') || q.includes('tillgång till bil');

  if ((asksLicense || asksOwnCar) && hasLicenseFact) {
    if (isNegativeFact(f.license)) {
      return { answer: 'nej', matched: true };
    }
    const asksSpecialClass =
      /\b(ce|de|be|a1|a2|am|mc|c|d)\s*-?\s*körkort\b|lastbilskörkort|busskörkort|taxiförar/i.test(q);
    if (asksLicense && !asksSpecialClass) {
      return { answer: 'ja', matched: true };
    }
  }

  if ((q.includes('truckkort') || q.includes('forklift')) && hasForkliftFact) {
    if (isNegativeFact(f.forklift)) {
      return { answer: 'nej', matched: true };
    }
    const asksSpecificTruckClass = /\b(a1|a2|a3|a4|b1|b2|b3|b4|c1|c2|d1|d2)\b/i.test(q);
    if (!asksSpecificTruckClass) {
      return { answer: 'ja', matched: true };
    }
  }

  return { answer: null, matched: false };
}

export function findOptionIndexForAnswer(answerText, options = []) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[?!.,*]/g, '').replace(/\s+/g, ' ').trim();
  const want = norm(answerText);
  if (!want || !Array.isArray(options) || !options.length) return -1;

  // 1. Exact text match always wins
  const exactIdx = options.findIndex((o) => norm(o) === want);
  if (exactIdx >= 0) return exactIdx;

  // 2. Boolean options (Ja/Nej or Yes/No): match strictly by parsed polarity, never substring inside words like "jag"
  const yesIdx = options.findIndex((o) => isBooleanOption(o, 'ja'));
  const noIdx = options.findIndex((o) => isBooleanOption(o, 'nej'));
  const polarity = parseBooleanAnswer(answerText);
  if (options.length === 2 && yesIdx >= 0 && noIdx >= 0) {
    if (polarity === 'ja') return yesIdx;
    if (polarity === 'nej') return noIdx;
    return -1;
  }
  if (polarity === 'nej' && noIdx >= 0 && want.length <= 6) {
    return noIdx;
  }
  if (polarity === 'ja' && yesIdx >= 0 && want.length <= 5) {
    return yesIdx;
  }

  // 3. Negative answer against non-boolean options (e.g. "Inget körkort", "Ingen erfarenhet"):
  //    never match positive terms mentioned inside a negated explanation like "Nej, jag har inte B-körkort"
  if (polarity === 'nej') {
    const negOptIdx = options.findIndex((o) => /^(nej|no|inget|ingen|saknar|ej)\b/i.test(norm(o)));
    if (negOptIdx >= 0) return negOptIdx;
    return -1;
  }

  // 4. Whole-phrase match (Unicode word boundaries prevent "ja" matching "jag", "no" matching "another", etc.)
  return options.findIndex((o) => {
    const on = norm(o);
    if (!on) return false;
    return (
      (want.length >= 2 && hasWholePhrase(on, want)) ||
      (on.length >= 4 && want.length >= 4 && hasWholePhrase(want, on))
    );
  });
}

export function matchCustomQAForOptions(questionText, options = [], customQA = []) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[?!.,*]/g, '').replace(/\s+/g, ' ').trim();
  const q = norm(questionText);
  if (!q) return null;

  const yesIdx = options.findIndex((o) => isBooleanOption(o, 'ja'));
  const noIdx = options.findIndex((o) => isBooleanOption(o, 'nej'));
  const isBooleanPair = options.length === 2 && yesIdx >= 0 && noIdx >= 0;

  for (const qa of customQA || []) {
    const qn = norm(qa.q);
    if (qn.length < 5) continue;
    if (q.includes(qn) || qn.includes(q)) {
      const rawAnswer = String(qa.a || '').trim();
      if (!rawAnswer) continue;

      if (!options.length) {
        return { matched: true, indices: [], textValue: rawAnswer };
      }

      // For 2-option Ja/Nej (or Yes/No) questions, decide strictly from the answer's leading boolean polarity.
      // Never scan trailing Swedish explanation clauses like "jag har inte körkort" where "jag" contains "ja"!
      if (isBooleanPair) {
        const polarity = parseBooleanAnswer(rawAnswer);
        if (polarity === 'ja') return { matched: true, indices: [yesIdx], textValue: '' };
        if (polarity === 'nej') return { matched: true, indices: [noIdx], textValue: '' };
        continue;
      }

      // For negated answers on multi-option questions (e.g. "Nej, jag har inte B-körkort"),
      // only match an explicit negative option — never match positive terms after "inte"/"inget".
      const polarity = parseBooleanAnswer(rawAnswer);
      if (polarity === 'nej') {
        const negIdx = findOptionIndexForAnswer(rawAnswer, options);
        if (negIdx >= 0) {
          return { matched: true, indices: [negIdx], textValue: '' };
        }
        continue;
      }

      const wantedParts = rawAnswer
        .split(/[,;|]/)
        .map((p) => norm(p))
        .filter(Boolean);
      if (!wantedParts.length) continue;

      // Pass 1: Exact option matches always take precedence
      const exactIndices = [];
      options.forEach((opt, idx) => {
        const on = norm(opt);
        if (!on) return;
        if (wantedParts.some((w) => on === w)) {
          exactIndices.push(idx);
        }
      });
      if (exactIndices.length > 0) {
        return { matched: true, indices: exactIndices, textValue: '' };
      }

      // Pass 2: Whole-phrase matches (Unicode word boundaries; short <=3 char options never match inside long prose)
      const phraseIndices = [];
      options.forEach((opt, idx) => {
        const on = norm(opt);
        if (!on) return;
        for (const w of wantedParts) {
          if (
            (w.length >= 2 && hasWholePhrase(on, w)) ||
            (on.length >= 4 && w.length >= 4 && hasWholePhrase(w, on))
          ) {
            if (!phraseIndices.includes(idx)) phraseIndices.push(idx);
          }
        }
      });

      if (phraseIndices.length > 0) {
        return { matched: true, indices: phraseIndices, textValue: '' };
      }
    }
  }
  return null;
}

export function matchSelectAnswer(labelText, payload) {
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const l = norm(labelText);
  const ax = payload?.axfoodQuestionnaire || {};
  const f = payload?.facts || {};

  if (l.includes('tidigare arbetat') && l.includes('axfood')) return ax.workedInAxfoodBefore || 'Nej';
  if (l.includes('arbetar du') && l.includes('axfood') && l.includes('idag')) return ax.workingInAxfoodNow || 'Nej';
  if (l.includes('personnummer') && l.includes('land')) return ax.personalIdCountry || 'Sverige';
  if (l.includes('typ av personnummer')) return ax.personalIdType || 'Personnummer';
  if (l.includes('sälj och service') || l.includes('salj och service')) {
    return ax.salesAndServiceExperience || '3-Längre än 1 år';
  }
  if (l.includes('dagligvaruhandel')) return ax.groceryExperience || '1-Ingen erfarenhet';
  if (l.includes('fyllt 16') || l.includes('minst 16') || l.includes('gått ur nian') || l.includes('årskurs 9') || l.includes('över 18') || l.includes('fyllt 18')) {
    return 'Ja';
  }
  if (l.includes('06:00') || l.includes('kl 06') || l.includes('tidig morgon')) {
    return ax.earlyMorningFrom06 || 'Ja';
  }
  if (l.includes('dagtid')) return ax.daytime || 'Ja';
  if (l.includes('kväll')) return ax.evenings || 'Ja';
  if (l.includes('helg')) return ax.weekends || 'Ja';
  if (l.includes('tilltal')) return f.salutation || 'Herr';
  if (l.includes('var hittade du') || l.includes('källa')) return f.source || 'Arbetsförmedlingen';
  if (l.includes('arbetstillstånd') || l.includes('rätt att arbeta')) return f.workPermit || 'Ja';
  if (l.includes('körkort') || l.includes('driving license') || l.includes('driving licence')) {
    return isNegativeFact(f.license) ? 'Nej' : 'Ja';
  }
  if (l.includes('truckkort') || l.includes('forklift')) {
    return isNegativeFact(f.forklift) ? 'Nej' : 'Ja';
  }

  for (const qa of payload?.customQA || []) {
    const qn = norm(qa.q).replace(/[?!.,]/g, '');
    if (qn.length >= 6 && l.includes(qn)) return qa.a;
  }
  return null;
}

export function decideBooleanAnswer(questionText, payload) {
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const q = norm(questionText);
  const f = payload?.facts || {};
  const ax = payload?.axfoodQuestionnaire || {};

  // 0. Structured Profile Settings (Körkort / Truckkort) are authoritative for direct yes/no checks
  const factAuth = decideAuthoritativeFactBoolean(q, payload);
  if (factAuth.matched) return factAuth;

  // 1. User's explicit AI memory (customQA) takes highest priority for all other questions
  for (const qa of payload?.customQA || []) {
    const qn = norm(qa.q).replace(/[?!.,]/g, '');
    if (qn.length >= 6 && (q.includes(qn) || qn.includes(q))) {
      const polarity = parseBooleanAnswer(qa.a);
      if (polarity) return { answer: polarity, matched: true };
    }
  }

  // 2. Fact-based checks (safe defaults: empty/missing license or forklift never claims 'ja')
  if (
    q.includes('körkort') ||
    q.includes('driving license') ||
    q.includes('driving licence') ||
    q.includes('egen bil') ||
    q.includes('tillgång till bil')
  ) {
    if (isNegativeFact(f.license)) return { answer: 'nej', matched: true };
    const specialMatch = q.match(/\b(ce|de|be|a1|a2|am|mc|c|d)\s*-?\s*körkort\b/i);
    if (specialMatch || /lastbilskörkort|busskörkort|taxiförar/i.test(q)) {
      const reqClass = specialMatch?.[1]?.toLowerCase();
      if (!reqClass || !new RegExp(`\\b${reqClass}\\b`, 'i').test(norm(f.license))) {
        return { answer: 'nej', matched: true };
      }
    }
    return { answer: 'ja', matched: true };
  }
  if (q.includes('truckkort') || q.includes('forklift')) {
    return { answer: isNegativeFact(f.forklift) ? 'nej' : 'ja', matched: true };
  }
  if (q.includes('dagligvaruhandel')) {
    return { answer: String(ax.groceryExperience || '').toLowerCase().includes('ingen') ? 'nej' : 'ja', matched: true };
  }

  // 3. Explicit negative-default questions (never falsely claim "Ja")
  if (
    q.includes('tidigare arbetat') ||
    q.includes('arbetat hos oss') ||
    q.includes('arbetar du inom') ||
    q.includes('tidigare anställd') ||
    q.includes('under 18') ||
    q.includes('dömd för') ||
    q.includes('anhörig') ||
    q.includes('närstående') ||
    q.includes('släkting')
  ) {
    return { answer: 'nej', matched: true };
  }

  // 3b. Axfood / retail shift preferences from profile
  if (q.includes('tidig morgon') || q.includes('06:00') || q.includes('kl 06')) {
    return { answer: parseBooleanAnswer(ax.earlyMorningFrom06 || 'Ja') === 'nej' ? 'nej' : 'ja', matched: true };
  }
  if (q.includes('dagtid')) {
    return { answer: parseBooleanAnswer(ax.daytime || 'Ja') === 'nej' ? 'nej' : 'ja', matched: true };
  }
  if (q.includes('kväll')) {
    return { answer: parseBooleanAnswer(ax.evenings || 'Ja') === 'nej' ? 'nej' : 'ja', matched: true };
  }
  if (q.includes('helg')) {
    return { answer: parseBooleanAnswer(ax.weekends || 'Ja') === 'nej' ? 'nej' : 'ja', matched: true };
  }

  // 4. Positive profile-backed checks
  if (
    q.includes('svenska') ||
    q.includes('engelska') ||
    q.includes('swedish') ||
    q.includes('english') ||
    q.includes('arbetstillstånd') ||
    q.includes('rätt att arbeta') ||
    q.includes('work permit') ||
    q.includes('fyllt 18') ||
    q.includes('över 18') ||
    q.includes('fyllt 16') ||
    q.includes('minst 16') ||
    q.includes('gått ur nian') ||
    q.includes('årskurs 9') ||
    q.includes('minst 18') ||
    q.includes('skift') ||
    q.includes('oregelbundna tider') ||
    q.includes('flexibel') ||
    q.includes('omgående') ||
    q.includes('belastningsregist') ||
    q.includes('service') ||
    q.includes('kassa') ||
    q.includes('restaurang') ||
    q.includes('städ') ||
    q.includes('lager') ||
    q.includes('fysisk') ||
    q.includes('gdpr') ||
    q.includes('samtycke') ||
    q.includes('integritet') ||
    q.includes('villkor')
  ) {
    return { answer: 'ja', matched: true };
  }

  return { answer: null, matched: false };
}

function getEdgeAndChromePaths() {
  const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  return {
    edge: [
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    ].find((p) => fs.existsSync(p)),
    chrome: [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')
    ].find((p) => fs.existsSync(p))
  };
}

export function detectBrowserEngine() {
  try {
    const pwExec = chromium.executablePath();
    if (pwExec && fs.existsSync(pwExec)) {
      return {
        available: true,
        engine: 'Playwright Chromium',
        channel: null,
        executablePath: pwExec
      };
    }
  } catch {}

  const systemBrowsers = getEdgeAndChromePaths();
  if (systemBrowsers.edge) {
    return {
      available: true,
      engine: 'Microsoft Edge (System)',
      channel: 'msedge',
      executablePath: systemBrowsers.edge
    };
  }
  if (systemBrowsers.chrome) {
    return {
      available: true,
      engine: 'Google Chrome (System)',
      channel: 'chrome',
      executablePath: systemBrowsers.chrome
    };
  }
  return {
    available: false,
    engine: 'Ingen webbläsare hittad',
    channel: null,
    executablePath: ''
  };
}

async function launchBrowserWithFallback(headless) {
  const detected = detectBrowserEngine();
  if (!detected.available) {
    throw new Error(
      'Ingen kompatibel Chromium/Edge/Chrome-webbläsare hittades. Klicka på "Installera webbläsare" i inställningarna.'
    );
  }
  const launchOpts = { headless };
  if (detected.channel) {
    launchOpts.channel = detected.channel;
  } else if (detected.executablePath) {
    launchOpts.executablePath = detected.executablePath;
  }
  const browser = await chromium.launch(launchOpts);
  return { browser, engineName: detected.engine };
}

export function installPlaywrightChromium() {
  return new Promise((resolve, reject) => {
    const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    execFile(npxCmd, ['playwright', 'install', 'chromium'], { timeout: 300000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr || err.message || 'Kunde inte installera Playwright Chromium.'));
      } else {
        resolve({ ok: true, output: stdout });
      }
    });
  });
}

function writeTempFiles(payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platssok-'));
  const base = makeShortName(payload.fullName);
  const safeCvBase = payload.cvFileName
    ? String(payload.cvFileName).replace(/[<>:"/\\|?*\x00-\x1F]/g, '').trim()
    : '';
  const cvFileName = safeCvBase && /\.pdf$/i.test(safeCvBase) ? safeCvBase : `${base}_CV.pdf`;
  const cvPath = path.join(dir, cvFileName);
  const letterPath = path.join(dir, `${base}_Personligt_Brev.pdf`);

  if (payload.cvPdfPath && fs.existsSync(payload.cvPdfPath)) {
    fs.copyFileSync(payload.cvPdfPath, cvPath);
  } else if (payload.cvPdfBase64) {
    fs.writeFileSync(cvPath, Buffer.from(payload.cvPdfBase64, 'base64'));
  }

  if (payload.letterPdfBase64) {
    fs.writeFileSync(letterPath, Buffer.from(payload.letterPdfBase64, 'base64'));
  } else if (payload.coverLetter) {
    fs.writeFileSync(letterPath, createFormattedPdfBuffer(payload.coverLetter));
  }

  return { dir, cvPath, letterPath };
}

async function detectManualGate(page) {
  try {
    // Check frame URLs directly so closed-Shadow-DOM widgets (e.g. Cloudflare Turnstile on Varbi) are always caught
    const captchaFrameUrl = page
      .frames()
      .some((f) => /challenges\.cloudflare\.com|\/turnstile\/|recaptcha\/api2|hcaptcha\.com/i.test(f.url() || ''));

    const info = await page.evaluate(() => {
      const text = (document.body?.innerText || '').toLowerCase();
      const hasBankId =
        /\b(mobilt bankid|logga in med bankid|öppna bankid|skanna qr-koden med bankid)\b/i.test(text);
      const hasCaptchaDom = Boolean(
        document.querySelector(
          'iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="challenges.cloudflare.com" i], input[name="cf-turnstile-response"], input[name="g-recaptcha-response"], input[name="h-captcha-response"], .g-recaptcha, .h-captcha, .cf-turnstile'
        )
      );
      const hasCaptchaText =
        /\b(verify you are human|bekräfta att du inte är en robot|i'm not a robot|jag är inte en robot|checking your browser)\b/i.test(
          text
        );
      return { hasBankId, hasCaptcha: hasCaptchaDom || hasCaptchaText };
    });
    if (info.hasBankId) {
      return 'Sidan kräver BankID — klicka "Fyll i & låt mig slutföra" för att logga in manuellt.';
    }
    if (captchaFrameUrl || info.hasCaptcha) {
      return 'Sidan har en CAPTCHA / Cloudflare-kontroll — klicka "Fyll i & låt mig slutföra" för att slutföra manuellt.';
    }
  } catch {}
  return null;
}

async function handleAxfoodLogin(page, payload, pushStep) {
  const hasCreds = Boolean(payload.axfoodEmail && payload.axfoodPassword);
  if (!hasCreds) return { attempted: false, loggedIn: false };

  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    const bodyText = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
    const frameUrl = (frame.url() || '').toLowerCase();
    const isAxfoodOrSf =
      /successfactors\.eu|axfood|citygross|willys|hemkop/i.test(frameUrl) ||
      /kandidatprofil:\s*logga in|har du en kandidatprofil|axfoodkoncernen/i.test(bodyText);
    if (!isAxfoodOrSf) continue;

    const passInput = frame.locator('input[type="password"]:visible').first();
    if (!(await passInput.isVisible().catch(() => false))) continue;

    // Crucial: match ONLY visible non-hidden inputs (SuccessFactors places hidden inputs like name="isInternalUser" before #username!)
    const emailInput = frame
      .locator(
        'input[type="email"]:visible, input[type="text"][name*="user" i]:visible, input[type="text"][id*="user" i]:visible, input[type="text"][name*="mail" i]:visible, input[type="text"][id*="mail" i]:visible, input[type="text"]:visible'
      )
      .first();

    if (!(await emailInput.isVisible().catch(() => false))) continue;

    await emailInput.fill(payload.axfoodEmail, { timeout: 3000 }).catch(() => {});
    await passInput.fill(payload.axfoodPassword, { timeout: 3000 }).catch(() => {});

    const loginBtn = frame
      .locator(
        'button:has-text("Logga in"):visible, button[type="submit"]:visible, input[type="submit"][value*="Logga in" i]:visible, input[type="button"][value*="Logga in" i]:visible'
      )
      .first();
    if (await loginBtn.isVisible().catch(() => false)) {
      await loginBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(1500);
      const stillOnLogin = await frame.locator('input[type="password"]:visible').first().isVisible().catch(() => false);
      if (!stillOnLogin) {
        pushStep('Loggade in på Axfood / kandidatprofil');
        return { attempted: true, loggedIn: true };
      }
      pushStep('Axfood-inloggningen nekades eller krävde komplettering');
      return { attempted: true, loggedIn: false };
    }
  }
  return { attempted: false, loggedIn: false };
}

async function detectLoginWall(page, { attemptedAxfoodLogin = false, hasAxfoodCreds = false } = {}) {
  try {
    const url = (page.url() || '').toLowerCase();
    for (const frame of page.frames()) {
      if (isTrackerFrameUrl(frame.url())) continue;
      const state = await frame
        .evaluate(() => {
          const isVis = (el) => {
            const r = el.getBoundingClientRect();
            const s = window.getComputedStyle(el);
            return (r.width > 0 || r.height > 0) && s.display !== 'none' && s.visibility !== 'hidden';
          };
          const hasVisiblePassword = Array.from(document.querySelectorAll('input[type="password"]')).some(isVis);
          if (!hasVisiblePassword) return null;
          const hasAppFormInputs = Array.from(document.querySelectorAll('input[type="file"], textarea')).some(isVis);
          if (hasAppFormInputs) return null;
          const text = (document.body?.innerText || '').toLowerCase();
          const looksLikeLogin =
            /kandidatprofil:\s*logga in|har du en kandidatprofil|log in to your|logga in|sign in|create a .*account|skapa en kandidatprofil|glömt lösenord|forgotten your password/i.test(
              text
            );
          return looksLikeLogin ? { text } : null;
        })
        .catch(() => null);

      if (!state) continue;

      const isAxfood =
        /successfactors\.eu|axfood|citygross/i.test(url) || /axfoodkoncernen|kandidatprofil:\s*logga in/i.test(state.text);
      if (isAxfood) {
        if (!hasAxfoodCreds) {
          return 'Sidan kräver inloggning till Axfood kandidatprofil (City Gross/Willys/Hemköp). Fyll i din Axfood-inloggning under Inställningar → Formulär & AI-minne, eller klicka "Fyll i & låt mig slutföra".';
        }
        if (attemptedAxfoodLogin) {
          return 'Inloggningen till Axfood (City Gross/Willys/Hemköp) misslyckades. Kontrollera din Axfood e-post och lösenord under Inställningar, eller använd "Fyll i & låt mig slutföra".';
        }
      }
      if (/varbi\.com/i.test(url) || /varbi account/i.test(state.text)) {
        return 'Arbetsgivaren använder Varbi och kräver inloggning — klicka "Fyll i & låt mig slutföra" för att logga in en gång så sparas din session.';
      }
      return 'Sidan kräver inloggning på arbetsgivarens karriärportal — klicka "Fyll i & låt mig slutföra" för att logga in en gång så sparas din session.';
    }
  } catch {}
  return null;
}

async function fillSelectsDeterministic(frame, payload, pushStep) {
  const selects = await frame
    .evaluate(() => {
      const getLabel = (el) => {
        const parts = [];
        if (el.getAttribute('aria-label')) parts.push(el.getAttribute('aria-label'));
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          for (const id of labelledBy.split(/\s+/)) {
            const n = document.getElementById(id);
            if (n) parts.push(n.innerText || n.textContent || '');
          }
        }
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) parts.push(lbl.innerText || lbl.textContent || '');
        }
        if (!parts.length) {
          let cur = el.parentElement;
          for (let i = 0; i < 4 && cur; i++) {
            // Stop walking up once an ancestor wraps multiple <select> dropdowns so sibling questions never bleed into each other
            if (cur.querySelectorAll('select').length > 1) break;
            const txt = (cur.innerText || '').trim();
            if (txt && txt.length < 280) parts.push(txt);
            cur = cur.parentElement;
          }
        }
        return parts.join(' ');
      };

      return Array.from(document.querySelectorAll('select')).map((sel, index) => ({
        index,
        label: getLabel(sel),
        options: Array.from(sel.options).map((o) => ({
          value: o.value,
          text: (o.textContent || '').trim()
        }))
      }));
    })
    .catch(() => []);

  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const toApply = [];

  for (const s of selects) {
    const wanted = matchSelectAnswer(s.label, payload);
    if (!wanted) continue;
    const validOpts = s.options.filter((o) => norm(o.value) || norm(o.text));
    if (!validOpts.length) continue;

    let chosen = null;
    const wNorm = norm(wanted);
    const byVal = validOpts.find((o) => norm(o.value) === wNorm);
    if (byVal) {
      chosen = byVal.value;
    } else {
      const idx = findOptionIndexForAnswer(
        wanted,
        validOpts.map((o) => o.text)
      );
      if (idx >= 0) chosen = validOpts[idx].value;
    }
    if (chosen !== null) toApply.push({ index: s.index, value: chosen });
  }

  if (toApply.length) {
    const count = await frame
      .evaluate((changes) => {
        const all = document.querySelectorAll('select');
        let n = 0;
        for (const ch of changes) {
          const sel = all[ch.index];
          if (sel && sel.value !== ch.value) {
            sel.value = ch.value;
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            sel.dispatchEvent(new Event('blur', { bubbles: true }));
            n++;
          }
        }
        return n;
      }, toApply)
      .catch(() => 0);
    if (count > 0) pushStep(`Fyllde i ${count} rullgardinsmenyer`);
  }
}

// Extracts ALL still-unanswered questions in a frame (multi-option radios, multi-select checkbox groups,
// unfilled dropdowns, and empty required short text/number inputs) and tags them with deterministic DOM ids.
async function extractUnansweredQuestionsInFrame(frame, frameIdx, passIdx = 0) {
  return frame
    .evaluate(({ fIdx, pIdx }) => {
      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 || rect.height > 0;
      };

      const isPointerLocked = (el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          const st = window.getComputedStyle(cur);
          if (st.pointerEvents === 'none') return true;
          cur = cur.parentElement;
        }
        return false;
      };

      const findQuestionContainer = (el) => {
        // Always check semantic <fieldset> and explicit .question wrapper FIRST (e.g. Teamtailor)
        // before falling back to generic inner divs!
        return (
          el.closest('fieldset') ||
          el.closest('.question, [data-question-type], [data-question-id], [role="radiogroup"], [role="group"], .form-group') ||
          el.closest('div[class*="question" i], div[class*="field" i]') ||
          el.parentElement?.parentElement
        );
      };

      const cleanText = (s) => String(s || '').replace(/\s+/g, ' ').trim();

      const extractHeading = (container, optionLabels) => {
        if (!container) return '';
        const optionSet = new Set(optionLabels.map((o) => cleanText(o).toLowerCase()));
        // Prefer semantic <legend> or top-level label/heading that is NOT one of the option labels
        const candidates = container.querySelectorAll(
          'legend, h1, h2, h3, h4, h5, label.question-title, [class*="question" i] > label, :scope > label, :scope > div > label, p'
        );
        for (const el of candidates) {
          if (el.closest('.choice-input-wrapper')) continue;
          const t = cleanText(el.innerText || el.textContent).replace(/\bobligatoriskt\b/gi, '').trim();
          if (t && t.length >= 5 && !optionSet.has(t.toLowerCase())) {
            return t.slice(0, 260);
          }
        }
        let raw = cleanText(container.innerText || '');
        for (const opt of optionLabels) {
          if (opt && opt.length >= 2) {
            raw = raw.split(opt).join(' ');
          }
        }
        raw = raw.replace(/\b(måste anges|obligatoriskt)\b/gi, '').replace(/\s+/g, ' ').trim();
        return raw.slice(0, 260);
      };

      const looksRequired = (container, inputs = []) => {
        if (inputs.some((i) => i.required || i.getAttribute('aria-required') === 'true')) return true;
        const txt = (container?.innerText || '').trim();
        if (txt.includes('*') || /måste anges|obligatorisk|required/i.test(txt)) return true;
        if (container?.getAttribute('aria-required') === 'true') return true;
        return false;
      };

      const questions = [];
      let qCounter = 0;

      // 1. Native radio groups (handles BOTH Ja/Nej AND 3+ option groups like age brackets!)
      const radioMap = new Map();
      let anonRadio = 0;
      for (const r of document.querySelectorAll('input[type="radio"]')) {
        const lbl = (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)) || r.closest('label') || r.parentElement;
        if (!isVisible(r) && !isVisible(lbl)) continue;
        if (isPointerLocked(r)) continue; // Wait until Teamtailor unlocks gated section!
        const key =
          r.name ||
          findQuestionContainer(r)?.id ||
          `anon_r_${anonRadio++}`;
        if (!radioMap.has(key)) radioMap.set(key, []);
        radioMap.get(key).push(r);
      }

      for (const [, radios] of radioMap.entries()) {
        if (radios.some((r) => r.checked)) continue;
        const container = findQuestionContainer(radios[0]);

        const qid = `p${pIdx}_f${fIdx}_q${qCounter++}`;
        if (container) container.setAttribute('data-platssok-qbox', qid);

        const options = [];
        radios.forEach((r, idx) => {
          const lblEl =
            (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)) ||
            r.closest('label') ||
            r.closest('.choice-input-wrapper') ||
            r.parentElement;
          const labelTxt = cleanText(lblEl?.innerText || r.getAttribute('aria-label') || r.value || '');
          r.setAttribute('data-platssok-qid', qid);
          r.setAttribute('data-platssok-opt', String(idx));
          if (lblEl) {
            lblEl.setAttribute('data-platssok-lbl-qid', qid);
            lblEl.setAttribute('data-platssok-lbl-opt', String(idx));
          }
          options.push(labelTxt);
        });

        const questionText = extractHeading(container, options);
        if (!questionText && options.length < 2) continue;
        questions.push({
          id: qid,
          type: 'radio',
          required: looksRequired(container, radios),
          question: questionText || options.join(' / '),
          options
        });
      }

      // 2. Custom button / ARIA radiogroups (Teamtailor/React toggle pills & SAP SuccessFactors <span role="radio">)
      for (const grp of document.querySelectorAll('[role="radiogroup"], [data-question-type="boolean"], [data-question-type="alternatives"]')) {
        if (!isVisible(grp) || isPointerLocked(grp) || grp.querySelector('input[type="radio"]') || grp.querySelector('input[type="checkbox"]')) continue;
        const btns = Array.from(grp.querySelectorAll('button, [role="radio"]')).filter((b) => isVisible(b));
        if (btns.length < 2) continue;
        const alreadySelected = btns.some(
          (b) =>
            b.getAttribute('aria-checked') === 'true' ||
            b.getAttribute('aria-pressed') === 'true' ||
            b.classList.contains('selected') ||
            b.classList.contains('active') ||
            b.parentElement?.classList.contains('radioOn')
        );
        if (alreadySelected) continue;

        const container =
          grp.closest('.RCMFormField, .rcmFormQuestionElement, fieldset, .question, .form-group') || grp;
        const qid = `p${pIdx}_f${fIdx}_q${qCounter++}`;
        container.setAttribute('data-platssok-qbox', qid);
        const options = [];
        btns.forEach((b, idx) => {
          b.setAttribute('data-platssok-qid', qid);
          b.setAttribute('data-platssok-opt', String(idx));
          const lblEl = b.closest('.globalRadio, label') || b.parentElement;
          if (lblEl && lblEl !== b) {
            lblEl.setAttribute('data-platssok-lbl-qid', qid);
            lblEl.setAttribute('data-platssok-lbl-opt', String(idx));
          }
          const optTxt = cleanText(
            b.innerText ||
              b.getAttribute('aria-label') ||
              b.parentElement?.innerText ||
              lblEl?.innerText ||
              ''
          );
          options.push(optTxt);
        });
        questions.push({
          id: qid,
          type: 'radio',
          required: looksRequired(container, btns),
          question: extractHeading(container, options),
          options
        });
      }

      // 3. Multi-select checkbox groups (e.g., "Vilken period har du möjlighet att arbeta?" -> 3 checkboxes)
      const cbContainers = new Map();
      for (const cb of document.querySelectorAll('input[type="checkbox"]')) {
        const lbl =
          (cb.id && document.querySelector(`label[for="${CSS.escape(cb.id)}"]`)) ||
          cb.closest('label') ||
          cb.closest('.choice-input-wrapper') ||
          cb.parentElement;
        if (!isVisible(cb) && !isVisible(lbl)) continue;
        if (isPointerLocked(cb)) continue;
        const ctx = cleanText(lbl?.innerText || '').toLowerCase();
        const cbName = (cb.name || cb.id || '').toLowerCase();
        if (
          /consent|gdpr|samtycke|integritet|villkor|godkänn|privacy|terms|personuppgift|nyhetsbrev|newsletter|future_jobs|strictly_necessary|analytics/i.test(
            `${ctx} ${cbName}`
          )
        ) {
          continue;
        }
        const container = findQuestionContainer(cb);
        if (!container) continue;
        if (!cbContainers.has(container)) cbContainers.set(container, []);
        cbContainers.get(container).push(cb);
      }

      for (const [container, cbs] of cbContainers.entries()) {
        if (cbs.length < 2) continue;
        if (cbs.some((cb) => cb.checked)) continue;

        const qid = `p${pIdx}_f${fIdx}_q${qCounter++}`;
        container.setAttribute('data-platssok-qbox', qid);
        const options = [];
        cbs.forEach((cb, idx) => {
          const lblEl =
            (cb.id && document.querySelector(`label[for="${CSS.escape(cb.id)}"]`)) ||
            cb.closest('label') ||
            cb.closest('.choice-input-wrapper') ||
            cb.parentElement;
          cb.setAttribute('data-platssok-qid', qid);
          cb.setAttribute('data-platssok-opt', String(idx));
          if (lblEl) {
            lblEl.setAttribute('data-platssok-lbl-qid', qid);
            lblEl.setAttribute('data-platssok-lbl-opt', String(idx));
          }
          options.push(cleanText(lblEl?.innerText || cb.getAttribute('aria-label') || cb.value || ''));
        });

        const questionText = extractHeading(container, options);
        if (!questionText) continue;
        questions.push({
          id: qid,
          type: 'checkbox-group',
          required: looksRequired(container, cbs),
          question: questionText,
          options
        });
      }

      // 4. Unfilled visible <select> dropdowns
      const selectPlaceholderRx =
        /^(vänligen\s+välj(\s+ett\s+alternativ)?|välj(\s+ett\s+alternativ|\s+alternativ)?|select(\s+an?\s+option|\s+one)?|choose(\s+an?\s+option)?|please\s+select|inget\s+valt|ingen\s+vald|ingen\s+markering|make\s+a\s+selection|--+|—+)$/i;
      for (const sel of document.querySelectorAll('select')) {
        if (!isVisible(sel) || isPointerLocked(sel)) continue;
        const curOpt = sel.options[sel.selectedIndex];
        const curVal = (sel.value || '').trim();
        const curTxt = cleanText(curOpt?.textContent || '').toLowerCase();
        const looksUnselected =
          !curVal ||
          Boolean(curOpt?.disabled) ||
          /^(null|undefined|placeholder|default|-1)$/i.test(curVal) ||
          selectPlaceholderRx.test(curTxt);
        if (!looksUnselected) continue;

        const realOpts = Array.from(sel.options)
          .map((o, idx) => ({ idx, value: o.value, text: cleanText(o.textContent), disabled: Boolean(o.disabled) }))
          .filter(
            (o) =>
              !o.disabled &&
              o.value &&
              !/^(null|undefined|placeholder|default|-1)$/i.test(o.value.trim()) &&
              !selectPlaceholderRx.test(o.text)
          );
        if (!realOpts.length) continue;

        const container = findQuestionContainer(sel);
        const qid = `p${pIdx}_f${fIdx}_q${qCounter++}`;
        sel.setAttribute('data-platssok-qid', qid);
        if (container) container.setAttribute('data-platssok-qbox', qid);

        const lbl = (sel.id && document.querySelector(`label[for="${CSS.escape(sel.id)}"]`)) || null;
        const nearLbl =
          lbl?.innerText ||
          sel.getAttribute('aria-label') ||
          extractHeading(container, realOpts.map((o) => o.text)) ||
          sel.closest('div, fieldset')?.querySelector('label, legend, p')?.innerText ||
          '';
        const qText = cleanText(nearLbl);
        if (!qText) continue;

        questions.push({
          id: qid,
          type: 'select',
          required: looksRequired(container, [sel]),
          question: qText,
          options: realOpts.map((o) => o.text)
        });
      }

      // 5. Empty required screening text, number, AND screening textarea fields (NOT cover letter!)
      const standardFieldRx = /first|last|förnamn|efternamn|email|e-post|mail|phone|telefon|city|ort|zip|postnummer|address|adress|linkedin|website|url|password|lösenord|personnummer|cover_letter|cover-letter|personligt brev/i;
      for (const inp of document.querySelectorAll('input[type="text"], input[type="number"], input:not([type]), textarea')) {
        if (!isVisible(inp) || isPointerLocked(inp) || (inp.value || '').trim()) continue;
        // Skip ARIA/SAP UI5 custom combobox inputs — those are handled by solveCustomComboboxesOnPage()
        if (inp.getAttribute('role') === 'combobox' || inp.classList.contains('rcmpaginatedselectinput')) continue;
        const meta = `${inp.name || ''} ${inp.id || ''} ${inp.placeholder || ''} ${inp.getAttribute('aria-label') || ''}`;
        if (standardFieldRx.test(meta)) continue;
        const container = findQuestionContainer(inp);
        const req = looksRequired(container, [inp]);
        if (!req) continue;

        const lbl = (inp.id && document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)) || null;
        const qText = cleanText(lbl?.innerText || inp.getAttribute('aria-label') || inp.placeholder || extractHeading(container, []))
          .replace(/\bobligatoriskt\b/gi, '')
          .trim();
        if (!qText || standardFieldRx.test(qText)) continue;

        const qid = `p${pIdx}_f${fIdx}_q${qCounter++}`;
        inp.setAttribute('data-platssok-qid', qid);
        if (container) container.setAttribute('data-platssok-qbox', qid);

        questions.push({
          id: qid,
          type: inp.tagName === 'TEXTAREA' ? 'textarea' : inp.type === 'number' ? 'number' : 'text',
          required: true,
          question: qText,
          options: []
        });
      }

      return questions;
    }, { fIdx: frameIdx, pIdx: passIdx })
    .catch(() => []);
}

async function applyOptionAnswersInFrame(frame, actions) {
  if (!actions.length) return 0;
  return frame
    .evaluate((acts) => {
      let applied = 0;
      for (const act of acts) {
        if (act.type === 'radio' || act.type === 'checkbox-group') {
          let touchedThisQuestion = false;
          for (const optIdx of act.indices || []) {
            const input = document.querySelector(`[data-platssok-qid="${act.id}"][data-platssok-opt="${optIdx}"]`);
            const lbl = document.querySelector(`[data-platssok-lbl-qid="${act.id}"][data-platssok-lbl-opt="${optIdx}"]`);

            if (input && (input.tagName === 'BUTTON' || input.getAttribute('role') === 'radio')) {
              input.click();
              const isChecked =
                input.getAttribute('aria-checked') === 'true' ||
                input.parentElement?.classList.contains('radioOn');
              if (!isChecked && lbl && typeof lbl.click === 'function') {
                lbl.click();
              }
              touchedThisQuestion = true;
            } else if (input) {
              if (lbl && typeof lbl.click === 'function') {
                lbl.click();
              }
              if (!input.checked) {
                input.click();
              }
              if (!input.checked) {
                input.checked = true;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
              }
              touchedThisQuestion = true;
            }
          }
          if (touchedThisQuestion) applied++;
        } else if (act.type === 'select') {
          const sel = document.querySelector(`select[data-platssok-qid="${act.id}"]`);
          const wantedIdx = (act.indices || [])[0];
          if (sel && Number.isInteger(wantedIdx)) {
            const placeholderRx =
              /^(vänligen\s+välj(\s+ett\s+alternativ)?|välj(\s+ett\s+alternativ|\s+alternativ)?|select(\s+an?\s+option|\s+one)?|choose(\s+an?\s+option)?|please\s+select|inget\s+valt|ingen\s+vald|ingen\s+markering|make\s+a\s+selection|--+|—+)$/i;
            const realOpts = Array.from(sel.options).filter((o) => {
              const txt = (o.textContent || '').replace(/\s+/g, ' ').trim();
              return (
                !o.disabled &&
                o.value &&
                !/^(null|undefined|placeholder|default|-1)$/i.test(o.value.trim()) &&
                !placeholderRx.test(txt)
              );
            });
            const targetOpt = realOpts[wantedIdx];
            if (targetOpt) {
              sel.value = targetOpt.value;
              sel.dispatchEvent(new Event('input', { bubbles: true }));
              sel.dispatchEvent(new Event('change', { bubbles: true }));
              sel.dispatchEvent(new Event('blur', { bubbles: true }));
              applied++;
            }
          }
        } else if ((act.type === 'text' || act.type === 'number' || act.type === 'textarea') && act.textValue) {
          const inp = document.querySelector(`[data-platssok-qid="${act.id}"]`);
          if (inp && !inp.value) {
            const proto =
              inp.tagName === 'TEXTAREA'
                ? Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')
                : Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
            if (proto?.set) proto.set.call(inp, act.textValue);
            else inp.value = act.textValue;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            inp.dispatchEvent(new Event('blur', { bubbles: true }));
            applied++;
          }
        }
      }
      return applied;
    }, actions)
    .catch(() => 0);
}

async function extractValidationErrorsAndSnapshot(page) {
  const combinedErrors = [];
  const snapshot = [];
  let hasLoadingAlert = false;

  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    const data = await frame
      .evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const loadingStatusRx =
          /^(läser in|laddar(\s+upp)?|loading|skickar(\s+ansökan)?|sparar|bearbetar|processing|submitting|saving|please wait|vänta|filen har laddats upp|file uploaded)[\s.…!]*$/i;
        const isVisibleEl = (el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) return false;
          const cs = window.getComputedStyle(el);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
        };
        const errDetails = [];
        let frameLoading = false;
        const errEls = document.querySelectorAll(
          '[role="alert"], .error, .field-error, .invalid-feedback, [aria-invalid="true"], [class*="error-message" i]'
        );
        const seenErr = new Set();
        for (const el of errEls) {
          if (!isVisibleEl(el)) continue;
          const msg = clean(el.innerText || el.getAttribute('aria-errormessage') || '');
          if (!msg || msg.length < 2 || msg.length > 180) continue;
          if (loadingStatusRx.test(msg)) {
            frameLoading = true;
            continue;
          }

          const container = el.closest(
            '[data-platssok-qbox], fieldset, .question, .form-group, div[class*="question" i], div[class*="field" i]'
          );
          let qLabel = '';
          if (container) {
            const h = container.querySelector('legend, label, h3, h4, p');
            const candidate = clean(h?.innerText || '');
            if (candidate && candidate !== msg && candidate.length >= 3) qLabel = candidate.slice(0, 120);
          }
          const formatted = qLabel ? `"${qLabel}" (${msg})` : msg;
          if (!seenErr.has(formatted)) {
            seenErr.add(formatted);
            errDetails.push(formatted);
          }
        }
        if (!frameLoading) {
          const busyEl = document.querySelector(
            '[aria-busy="true"], .sapUiLocalBusyIndicator, .busyIndicator, [class*="loading-spinner" i]'
          );
          if (busyEl && isVisibleEl(busyEl)) frameLoading = true;
        }

        const boxes = [];
        for (const box of document.querySelectorAll('[data-platssok-qbox]')) {
          const qid = box.getAttribute('data-platssok-qbox');
          const inputs = Array.from(box.querySelectorAll(`[data-platssok-qid="${qid}"]`));
          const options = inputs.map((i, idx) => {
            const lbl = document.querySelector(`[data-platssok-lbl-qid="${qid}"][data-platssok-lbl-opt="${idx}"]`);
            return clean(lbl?.innerText || i.innerText || i.getAttribute('aria-label') || '');
          }).filter(Boolean);
          const answered = inputs.some((i) => {
            if (i.tagName === 'SELECT') return Boolean((i.value || '').trim());
            if (i.type === 'radio' || i.type === 'checkbox') return Boolean(i.checked);
            if (i.tagName === 'BUTTON' || i.getAttribute('role') === 'radio') {
              return (
                i.getAttribute('aria-checked') === 'true' ||
                i.getAttribute('aria-pressed') === 'true' ||
                i.getAttribute('data-state') === 'checked' ||
                i.getAttribute('data-checked') === 'true' ||
                i.classList.contains('selected') ||
                i.classList.contains('active') ||
                i.parentElement?.classList.contains('radioOn')
              );
            }
            return Boolean((i.value || '').trim());
          });
          const errEl = box.querySelector('[role="alert"], .error, .field-error, .invalid-feedback, [class*="error" i]');
          const h = box.querySelector('legend, h3, h4, label, p');
          const boxText = box.innerText || '';
          const required =
            inputs.some((i) => i.required || i.getAttribute('aria-required') === 'true') ||
            box.getAttribute('aria-required') === 'true' ||
            boxText.includes('*') ||
            /måste anges|obligatorisk|required/i.test(boxText);
          boxes.push({
            question: clean(h?.innerText || '').slice(0, 200),
            type: inputs[0]?.type || inputs[0]?.tagName?.toLowerCase() || 'unknown',
            required,
            options: options.slice(0, 15),
            answered,
            validationError: clean(errEl?.innerText || '').slice(0, 120)
          });
        }

        const visibleButtons = Array.from(
          document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')
        )
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return (r.width > 0 || r.height > 0) && !el.closest('nav, header');
          })
          .map((el) => {
            const txt = clean(el.innerText || el.value || el.getAttribute('aria-label') || '');
            return txt ? `${el.tagName.toLowerCase()}[${el.type || 'btn'}]: ${txt.slice(0, 50)}` : '';
          })
          .filter(Boolean)
          .slice(0, 20);

        return { errDetails: errDetails.slice(0, 8), boxes: boxes.slice(0, 25), visibleButtons, frameLoading };
      })
      .catch(() => ({ errDetails: [], boxes: [], visibleButtons: [], frameLoading: false }));

    if (data.frameLoading) hasLoadingAlert = true;
    for (const e of data.errDetails) {
      if (!combinedErrors.includes(e)) combinedErrors.push(e);
    }
    snapshot.push(...data.boxes);
    if (data.visibleButtons?.length && snapshot.length === 0) {
      snapshot.push({
        question: 'Synliga knappar på sidan',
        type: 'debug-buttons',
        required: false,
        options: data.visibleButtons,
        answered: false,
        validationError: ''
      });
    }
  }

  return { errors: combinedErrors, formSnapshot: snapshot, hasLoadingAlert };
}

async function waitForPostSubmitOutcome(page, maxWaitMs = 9500) {
  const deadline = Date.now() + maxWaitMs;
  let quietChecks = 0;
  let lastDiag = { errors: [], formSnapshot: [], hasLoadingAlert: false };

  while (Date.now() < deadline) {
    const pageText = await page
      .evaluate(() => document.body?.innerText || '')
      .catch(() => null); // null indicates mid-navigation context reset

    if (pageText === null) {
      await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(500);
      continue;
    }

    if (CONFIRM_RX.test(pageText)) {
      return { confirmed: true, pageText, diag: { errors: [], formSnapshot: [], hasLoadingAlert: false } };
    }

    const diag = await extractValidationErrorsAndSnapshot(page);
    lastDiag = diag;

    const trimmed = pageText.trim();
    const isStillBusy =
      !trimmed ||
      diag.hasLoadingAlert ||
      /\b(läser in|skickar ansökan|laddar\.{2,3}|please wait|submitting)\b/i.test(trimmed.slice(0, 400));

    if (diag.errors.length > 0 && !isStillBusy) {
      return { confirmed: false, pageText, diag };
    }

    if (!isStillBusy) {
      quietChecks++;
      if (quietChecks >= 2) {
        return { confirmed: false, pageText, diag };
      }
    } else {
      quietChecks = 0;
    }

    await page.waitForTimeout(750);
  }

  const finalText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
  if (CONFIRM_RX.test(finalText)) {
    return { confirmed: true, pageText: finalText, diag: { errors: [], formSnapshot: [], hasLoadingAlert: false } };
  }
  const finalDiag = await extractValidationErrorsAndSnapshot(page);
  return { confirmed: false, pageText: finalText, diag: finalDiag || lastDiag };
}

async function fillContactInputsInFrame(frame, payload, { forcePhoneValue = '' } = {}) {
  if (isTrackerFrameUrl(frame.url())) return 0;

  let filledFields = 0;
  const fillIf = async (sel, val, forceOverwrite = false) => {
    if (!val) return;
    const strVal = String(val);
    const locator = frame.locator(sel);
    const count = Math.min(10, await locator.count().catch(() => 0));
    for (let i = 0; i < count; i++) {
      const el = locator.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const unavailable = await el
        .evaluate((node) => {
          if (
            node.disabled ||
            node.readOnly ||
            node.type === 'search' ||
            node.type === 'hidden' ||
            node.getAttribute('role') === 'combobox' ||
            node.classList.contains('rcmpaginatedselectinput')
          ) {
            return true;
          }
          let cur = node;
          while (cur && cur !== document.body) {
            if (window.getComputedStyle(cur).pointerEvents === 'none') return true;
            cur = cur.parentElement;
          }
          return false;
        })
        .catch(() => false);
      if (unavailable) continue;
      const cur = await el.inputValue({ timeout: 1500 }).catch(() => '');
      if (cur && cur.trim() && !forceOverwrite) return;
      if (forceOverwrite && cur.trim() === strVal.trim()) return;
      const ok = await el
        .fill(strVal, { timeout: 2500 })
        .then(() => true)
        .catch(() => false);
      let stuck = ok ? await el.inputValue({ timeout: 1000 }).catch(() => '') : '';
      if (!stuck || (forceOverwrite && stuck.trim() !== strVal.trim())) {
        // Fallback for controlled inputs where Playwright fill() did not commit value
        stuck = await el
          .evaluate((node, v) => {
            const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
            if (proto?.set) proto.set.call(node, v);
            else node.value = v;
            node.dispatchEvent(new Event('input', { bubbles: true }));
            node.dispatchEvent(new Event('change', { bubbles: true }));
            node.dispatchEvent(new Event('blur', { bubbles: true }));
            return node.value || '';
          }, strVal)
          .catch(() => '');
      } else {
        await el
          .evaluate((node) => {
            node.dispatchEvent(new Event('change', { bubbles: true }));
            node.dispatchEvent(new Event('blur', { bubbles: true }));
          })
          .catch(() => {});
      }
      if (stuck && stuck.trim()) {
        filledFields++;
        return;
      }
    }
  };

  await fillIf('input[name*="first" i], input[id*="first" i], input[placeholder*="Förnamn" i], input[autocomplete="given-name"]', payload.firstName);
  await fillIf('input[name*="last" i], input[id*="last" i], input[placeholder*="Efternamn" i], input[autocomplete="family-name"]', payload.lastName);
  await fillIf('input[name="name" i], input[placeholder*="Fullständigt namn" i], input[placeholder*="Ditt namn" i], input[autocomplete="name"]', payload.fullName);
  await fillIf('input[type="email"], input[name*="mail" i], input[placeholder*="E-post" i], input[autocomplete="email"]', payload.applicantEmail);
  await fillIf(
    'input[type="tel"], input[name*="phone" i], input[name*="telefon" i], input[placeholder*="Telefon" i], input[autocomplete="tel"]',
    forcePhoneValue || payload.phone,
    Boolean(forcePhoneValue)
  );
  await fillIf('input[name*="city" i], input[name*="ort" i], input[placeholder*="Ort" i], input[autocomplete="address-level2"]', payload.city);
  await fillIf('input[name*="zip" i], input[name*="post" i], input[placeholder*="Postnummer" i], input[autocomplete="postal-code"]', payload.postalCode);
  await fillIf('input[name*="address" i], input[name*="adress" i], input[autocomplete="street-address"]', payload.address);
  await fillIf('input[name*="linkedin" i], input[name*="website" i], input[name*="url" i]', payload.profileLink);

  if (payload.axfoodQuestionnaire?.personalNumber) {
    const pnrFilled = await frame
      .evaluate((pnr) => {
        let count = 0;
        for (const inp of document.querySelectorAll('input[type="text"], input:not([type])')) {
          if (
            inp.disabled ||
            inp.readOnly ||
            (inp.value || '').trim() ||
            inp.getAttribute('role') === 'combobox' ||
            inp.classList.contains('rcmpaginatedselectinput')
          ) {
            continue;
          }
          const r = inp.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          const lbl = inp.id ? document.querySelector(`label[for="${CSS.escape(inp.id)}"]`)?.innerText || '' : '';
          const box = inp.closest('.RCMFormField, .rcmFormElement, div, tr, fieldset, section')?.innerText || '';
          const ctx = `${inp.name || ''} ${inp.id || ''} ${inp.placeholder || ''} ${inp.getAttribute('aria-label') || ''} ${lbl} ${box}`.toLowerCase();
          // Exclude country/type picklist labels — only fill the actual personal ID number text box
          if (/typ av personnummer|personnummer från land/.test(ctx) && !/custnatlid|yyyymmdd/.test(ctx)) continue;
          if (/custnatlid|personnummer|yyyymmdd|natlid/.test(ctx)) {
            const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
            if (proto?.set) proto.set.call(inp, pnr);
            else inp.value = pnr;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            inp.dispatchEvent(new Event('blur', { bubbles: true }));
            count++;
          }
        }
        return count;
      }, payload.axfoodQuestionnaire.personalNumber)
      .catch(() => 0);
    filledFields += pnrFilled;
  }

  return filledFields;
}

async function fillCoverLetterInFrame(frame, coverLetter, { allowSingleFallback = false } = {}) {
  if (!coverLetter || isTrackerFrameUrl(frame.url())) return false;
  return frame
    .evaluate(
      ({ letter, singleFallback }) => {
        const isLocked = (el) => {
          let cur = el;
          while (cur && cur !== document.body) {
            if (window.getComputedStyle(cur).pointerEvents === 'none') return true;
            cur = cur.parentElement;
          }
          return false;
        };
        const all = Array.from(document.querySelectorAll('textarea')).filter((t) => {
          const r = t.getBoundingClientRect();
          return (r.width > 0 || r.height > 0) && !isLocked(t) && !(t.value || '').trim();
        });
        if (!all.length) return false;
        const isCoverMeta = (t) => {
          const parentTxt = (t.parentElement?.innerText || '').slice(0, 120);
          const meta = `${t.name || ''} ${t.id || ''} ${t.placeholder || ''} ${t.getAttribute('aria-label') || ''} ${parentTxt}`.toLowerCase();
          return /cover[_-]?letter|personligt brev|motivering|\bbrev\b|presentation/i.test(meta);
        };
        let target = all.find(isCoverMeta);
        if (!target && singleFallback && all.length === 1 && !all[0].closest('.question') && !/answers_attributes/i.test(all[0].name || '')) {
          target = all[0];
        }
        if (!target) return false;
        const proto = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
        if (proto?.set) proto.set.call(target, letter);
        else target.value = letter;
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        target.dispatchEvent(new Event('blur', { bubbles: true }));
        return true;
      },
      { letter: coverLetter, singleFallback: allowSingleFallback }
    )
    .catch(() => false);
}

async function fillStandardFieldsInFrame(frame, payload, files, pushStep) {
  if (isTrackerFrameUrl(frame.url())) return 0;

  let filledFields = 0;

  // Upload CV / Cover Letter BEFORE filling contact inputs: ATS platforms like Teamtailor
  // run an async resume-parser after CV upload that can overwrite/reset contact fields.
  const fileInputs = frame.locator('input[type="file"]');
  const fileCount = Math.min(6, await fileInputs.count().catch(() => 0));
  let uploadedCv = false;
  let uploadedLetter = false;
  let uploadedAnyFile = false;
  for (let i = 0; i < fileCount; i++) {
    const fi = fileInputs.nth(i);
    const alreadyHasFile = await fi.evaluate((el) => Boolean(el.files && el.files.length > 0)).catch(() => false);
    if (alreadyHasFile) continue;
    const info = await fi
      .evaluate((el) => {
        const lbl = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText || '' : '';
        let boxTxt = '';
        let cur = el.closest('label, .form-group, .field, div.mb-24, section, div');
        for (let step = 0; step < 4 && cur && cur !== document.body; step++) {
          if (cur.querySelectorAll('input[type="file"]').length > 1) break;
          const t = (cur.innerText || '').trim();
          if (t.length >= 3) {
            boxTxt = t.slice(0, 160);
            break;
          }
          cur = cur.parentElement;
        }
        const accept = (el.getAttribute('accept') || '').toLowerCase();
        const meta = `${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''} ${lbl} ${boxTxt}`.toLowerCase();
        return { meta, accept };
      })
      .catch(() => ({ meta: '', accept: '' }));

    const { meta, accept } = info;
    const isMediaOnlyAccept =
      /(image\/|video\/|audio\/|\.(png|jpe?g|gif|webp|svg|mp4|mov)\b)/i.test(accept) &&
      !/(pdf|msword|wordprocessingml|\*\/\*)/i.test(accept);
    const isAvatarMeta =
      /\b(profilbild|profile.?pic|avatar|porträtt|portrait|foto|photo|bild|image)\b/i.test(meta) &&
      !/\b(cv|resume|merit|brev|cover|letter|document|dokument|fil)\b/i.test(meta);
    if (isMediaOnlyAccept || isAvatarMeta) continue;

    const isExplicitCv = /\bcv\b|resume|merit/i.test(meta) && !/övriga|additional|other|brev|cover|letter/i.test(meta);
    const wantsLetter =
      /brev|cover|letter|motivering|övriga dokument|additional|other document/i.test(meta) ||
      (uploadedCv && !isExplicitCv);

    let targetFile = '';
    if (wantsLetter && !uploadedLetter && fs.existsSync(files.letterPath)) {
      targetFile = files.letterPath;
      uploadedLetter = true;
    } else if (!uploadedCv && fs.existsSync(files.cvPath)) {
      targetFile = files.cvPath;
      uploadedCv = true;
    }

    if (targetFile) {
      await fi.setInputFiles(targetFile, { timeout: 4000 }).catch(() => {});
      filledFields++;
      uploadedAnyFile = true;
      pushStep(`Laddade upp ${path.basename(targetFile)}`);
    }
  }

  if (uploadedAnyFile) {
    // Allow async CV upload / resume-parser autofill callbacks and AJAX dropzones to settle
    await frame.waitForTimeout(900).catch(() => {});
  }

  filledFields += await fillContactInputsInFrame(frame, payload);

  // Fill ONLY the actual cover-letter textarea (never overwrite screening question textareas)
  if (await fillCoverLetterInFrame(frame, payload.coverLetter, { allowSingleFallback: true })) {
    filledFields++;
    pushStep('Fyllde i personligt brev i textfält');
  }

  await fillSelectsDeterministic(frame, payload, pushStep);
  await frame.waitForTimeout(350).catch(() => {});
  await fillSelectsDeterministic(frame, payload, pushStep);

  await checkConsentCheckboxesInFrame(frame, pushStep);

  return filledFields;
}

async function checkConsentCheckboxesInFrame(frame, pushStep) {
  if (isTrackerFrameUrl(frame.url())) return 0;
  const checkedNow = await frame
    .evaluate(() => {
      const isLocked = (el) => {
        let cur = el;
        while (cur && cur !== document.body) {
          if (window.getComputedStyle(cur).pointerEvents === 'none') return true;
          cur = cur.parentElement;
        }
        return false;
      };
      let count = 0;
      for (const cb of document.querySelectorAll('input[type="checkbox"]')) {
        if (cb.checked || isLocked(cb)) continue;
        const r = cb.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        const idName = `${cb.id || ''} ${cb.name || ''}`.toLowerCase();
        // Never auto-check optional marketing / future-jobs / cookie toggles
        if (/future_jobs|marketing|newsletter|nyhetsbrev|strictly_necessary|analytics/i.test(idName)) continue;
        const ctx = (
          cb.closest('label, div, li')?.innerText ||
          cb.parentElement?.parentElement?.innerText ||
          ''
        ).toLowerCase();
        const isReq = cb.required || cb.getAttribute('aria-required') === 'true' || /\bobligatoriskt\b|\*/.test(ctx);
        const isPrivacy =
          /gdpr|samtycke|integritet|villkor|godkänn|privacy|terms|consent|personuppgift/i.test(`${idName} ${ctx}`);
        if (isPrivacy && (isReq || /consent_given/i.test(idName) || !/framtida|erbjudanden|future/i.test(ctx))) {
          cb.click();
          if (!cb.checked) {
            cb.checked = true;
            cb.dispatchEvent(new Event('input', { bubbles: true }));
            cb.dispatchEvent(new Event('change', { bubbles: true }));
          }
          count++;
        }
      }
      return count;
    })
    .catch(() => 0);
  if (checkedNow > 0) pushStep('Godkände obligatoriskt integritetssamtycke (GDPR)');
  return checkedNow;
}

async function solveAllScreeningQuestionsHybrid(page, payload, pushStep, unansweredOut, passIdx = 0) {
  const frames = page.frames().filter((f) => !isTrackerFrameUrl(f.url()));
  const pendingForAI = [];
  const frameByQid = new Map();
  let ruleAnsweredTotal = 0;

  const isBooleanMatch = (optText, wanted) => isBooleanOption(optText, wanted);

  // Pass 1: Extract unanswered questions across all frames and solve deterministic matches (authoritative facts + customQA + boolean rules)
  for (let fIdx = 0; fIdx < frames.length; fIdx++) {
    const frame = frames[fIdx];
    const extracted = await extractUnansweredQuestionsInFrame(frame, fIdx, passIdx);
    const deterministicActions = [];

    for (const q of extracted) {
      frameByQid.set(q.id, frame);

      // Priority 0: Structured Profile Settings (Körkort / Truckkort) on 2-option Ja/Nej radios
      if (q.type === 'radio' && q.options.length === 2) {
        const hasYesNo =
          q.options.some((o) => isBooleanMatch(o, 'ja')) &&
          q.options.some((o) => isBooleanMatch(o, 'nej'));
        if (hasYesNo) {
          const authFact = decideAuthoritativeFactBoolean(q.question, payload);
          if (authFact.matched && authFact.answer) {
            const idx = q.options.findIndex((o) => isBooleanMatch(o, authFact.answer));
            if (idx >= 0) {
              deterministicActions.push({ id: q.id, type: 'radio', indices: [idx] });
              continue;
            }
          }
        }
      }

      // Priority A: Exact customQA match against options or text
      const qaMatch = matchCustomQAForOptions(q.question, q.options, payload.customQA || []);
      if (qaMatch?.matched) {
        deterministicActions.push({
          id: q.id,
          type: q.type,
          indices: q.type === 'radio' || q.type === 'select' ? qaMatch.indices.slice(0, 1) : qaMatch.indices,
          textValue: qaMatch.textValue
        });
        continue;
      }

      // Priority B: Deterministic boolean rules ONLY if options are actually a 2-option Ja/Nej question
      if (q.type === 'radio' && q.options.length === 2) {
        const hasYesNo =
          q.options.some((o) => isBooleanMatch(o, 'ja')) &&
          q.options.some((o) => isBooleanMatch(o, 'nej'));
        if (hasYesNo) {
          const decision = decideBooleanAnswer(q.question, payload);
          if (decision.matched && decision.answer) {
            const idx = q.options.findIndex((o) => isBooleanMatch(o, decision.answer));
            if (idx >= 0) {
              deterministicActions.push({ id: q.id, type: 'radio', indices: [idx] });
              continue;
            }
          }
        }
      }

      // Otherwise queue for Hybrid Gemini Form Solver!
      pendingForAI.push(q);
    }

    if (deterministicActions.length) {
      ruleAnsweredTotal += await applyOptionAnswersInFrame(frame, deterministicActions);
    }
  }

  if (ruleAnsweredTotal > 0) {
    pushStep(`Besvarade ${ruleAnsweredTotal} kontrollfrågor via regler & AI-minne`);
  }

  // Pass 2: Send ALL remaining complex/multi-choice/checkbox/text questions to Gemini AI in ONE batch call!
  if (pendingForAI.length > 0 && typeof payload.solveQuestionsWithAI === 'function') {
    pushStep(`Analyserar ${pendingForAI.length} formulärfrågor med Gemini AI...`);
    const aiRes = await payload.solveQuestionsWithAI(pendingForAI).catch((err) => ({
      answers: new Map(),
      model: null,
      error: err.message
    }));

    const actionsByFrame = new Map();
    let aiAnsweredCount = 0;

    for (const q of pendingForAI) {
      const ans = aiRes.answers?.get(q.id);
      if (ans && ans.status === 'answered') {
        const frame = frameByQid.get(q.id);
        if (!actionsByFrame.has(frame)) actionsByFrame.set(frame, []);
        actionsByFrame.get(frame).push({
          id: q.id,
          type: q.type,
          indices: ans.selectedOptionIndices || [],
          textValue: ans.textValue || ''
        });
      } else {
        if (!unansweredOut.some((u) => u.question === q.question)) {
          unansweredOut.push({
            id: q.id,
            question: q.question,
            type: q.type,
            required: q.required,
            options: q.options || [],
            reason: ans?.reason || aiRes.error || 'Kunde inte besvaras säkert från din profil.'
          });
        }
      }
    }

    for (const [frame, acts] of actionsByFrame.entries()) {
      aiAnsweredCount += await applyOptionAnswersInFrame(frame, acts);
    }

    if (aiAnsweredCount > 0) {
      pushStep(`Gemini AI (${aiRes.model || 'Gemini'}) besvarade ${aiAnsweredCount} formulärfrågor (flerval/kryssrutor/text)`);
    }
  } else if (pendingForAI.length > 0) {
    for (const q of pendingForAI) {
      if (!unansweredOut.some((u) => u.question === q.question)) {
        unansweredOut.push({
          id: q.id,
          question: q.question,
          type: q.type,
          required: q.required,
          options: q.options || [],
          reason: 'AI-formulärlösaren var inte tillgänglig.'
        });
      }
    }
  }

  return { frameByQid };
}

async function ensureUnlockedStandardFields(
  page,
  payload,
  pushStep,
  contactStepLabel = 'Fyllde i %d kontaktuppgifter i upplåst sektion',
  { forcePhoneValue = '' } = {}
) {
  let touched = 0;
  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    const contacts = await fillContactInputsInFrame(frame, payload, { forcePhoneValue });
    if (contacts > 0) {
      touched += contacts;
      pushStep(contactStepLabel.replace('%d', String(contacts)));
    }
    const consentCount = await checkConsentCheckboxesInFrame(frame, pushStep);
    touched += consentCount;
    if (await fillCoverLetterInFrame(frame, payload.coverLetter)) {
      touched++;
      pushStep('Fyllde i personligt brev i upplåst textfält');
    }
  }
  return touched;
}

async function expandCollapsedSectionsOnPage(page, pushStep) {
  let expanded = false;
  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    // SAP SuccessFactors (Axfood / City Gross / Willys / Hemköp) collapses profile & question sections under "+ Utöka alla avsnitt"
    const expandAll = frame
      .locator(
        'a:has-text("Utöka alla avsnitt"), button:has-text("Utöka alla avsnitt"), span:has-text("Utöka alla avsnitt"), a:has-text("Expand all sections"), button:has-text("Expand all sections"), span:has-text("Expand all sections")'
      )
      .first();
    if (await expandAll.isVisible().catch(() => false)) {
      await expandAll.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      await expandAll.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(900);
      expanded = true;
      pushStep('Utökade alla hopfällda formuläravsnitt');
      break;
    }
  }
  return expanded;
}

async function uploadSuccessFactorsDocuments(page, files, pushStep) {
  let uploadedCount = 0;
  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    const fields = frame.locator('.attachmentField');
    const count = Math.min(6, await fields.count().catch(() => 0));
    if (!count) continue;

    for (let i = 0; i < count; i++) {
      const field = fields.nth(i);
      if (!(await field.isVisible().catch(() => false))) continue;
      const meta = await field
        .evaluate((el) => {
          const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
          const lbl = clean(el.querySelector('label, .rcmFormFieldLabel')?.innerText || '');
          const dl = el.querySelector('.attachmentLabel:not(.displayNone)');
          const curName = clean(dl?.innerText || '');
          return { lbl, curName };
        })
        .catch(() => ({ lbl: '', curName: '' }));

      const isCv = /^\s*cv\b|resume|merit/i.test(meta.lbl);
      const isLetter = /personligt brev|följebrev|cover letter/i.test(meta.lbl);
      const targetFile = isCv ? files.cvPath : isLetter ? files.letterPath : '';
      if (!targetFile || !fs.existsSync(targetFile)) continue;

      const targetBase = path.basename(targetFile);
      // Keep CV if the exact same CV filename is already uploaded; always refresh Personligt brev with tailored letter
      if (isCv && meta.curName && meta.curName.toLowerCase().includes(targetBase.toLowerCase())) {
        continue;
      }

      // If an older document is attached, remove it cleanly via SuccessFactors confirmation dialog
      const removeBtn = field.locator('.removeAttachments:visible').first();
      if (await removeBtn.isVisible().catch(() => false)) {
        await removeBtn.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        await removeBtn.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(450);
        const okBtn = frame
          .locator('.fd-dialog button:has-text("OK"):visible, [role="dialog"] button:has-text("OK"):visible')
          .first();
        if (await okBtn.isVisible().catch(() => false)) {
          await okBtn.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(1200);
        }
      }

      const addBtn = field.locator('.addAttachments:visible').first();
      if (!(await addBtn.isVisible().catch(() => false))) continue;
      await addBtn.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      await addBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(550);

      const fileInput = frame
        .locator('.calloutPopupWrapper input[type="file"], input[type="file"][name^="fileData"]')
        .last();
      if ((await fileInput.count().catch(() => 0)) > 0) {
        await fileInput.setInputFiles(targetFile, { timeout: 5000 }).catch(() => {});
        // Wait for SAP SuccessFactors AJAX upload to finish (up to 6s)
        for (let wait = 0; wait < 15; wait++) {
          await page.waitForTimeout(400);
          const done = await field.locator('.removeAttachments:visible').first().isVisible().catch(() => false);
          if (done) break;
        }
        uploadedCount++;
        pushStep(`Laddade upp ${targetBase} i Mina dokument`);
      } else {
        await page.keyboard.press('Escape').catch(() => {});
      }
    }
  }
  return uploadedCount;
}

async function findActiveSubmitButton(page) {
  const excludeRx =
    /logga in|sign in|logga ut|sign out|sök jobb|lediga jobb|search|prenumerera|avbryt|cancel|dela|share|linkedin|spara utkast|save draft|tillbaka|back|utöka|minimera|expand|collapse|välj fil|ladda upp|upload|ta bort|delete|remove|alternativ|visa|dölj/i;
  const highPriorityRx =
    /skicka\s+ansökan|skicka\s+in|spara\s+och\s+ansök|sök\s+tjänsten|slutför|submit\s+application/i;

  let fallbackMatch = null;

  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    const candidates = frame.locator(
      '[id$="_submitBtn"], button[type="submit"], input[type="submit"], button:has-text("Skicka ansökan"), button:has-text("Skicka in"), button:has-text("Spara och ansök"), button:has-text("Sök tjänsten"), button:has-text("Slutför"), button:has-text("Submit application"), button:has-text("Submit"), button:has-text("Skicka"), button:has-text("Ansök"), button:has-text("Apply"), input[type="button"][value*="Ansök" i], input[type="button"][value*="Skicka" i], input[type="button"][value*="Apply" i], input[type="button"][value*="Submit" i], [role="button"]:has-text("Ansök"), [role="button"]:has-text("Skicka"), [role="button"]:has-text("Apply"), [role="button"]:has-text("Submit")'
    );
    const count = await candidates.count().catch(() => 0);
    for (let i = count - 1; i >= 0; i--) {
      const btn = candidates.nth(i);
      if (!(await btn.isVisible().catch(() => false))) continue;
      if (!(await btn.isEnabled().catch(() => false))) continue;
      const meta = await btn
        .evaluate((el) => {
          let cur = el;
          while (cur && cur !== document.body) {
            if (window.getComputedStyle(cur).pointerEvents === 'none') return { blocked: true };
            cur = cur.parentElement;
          }
          // Skip SAP SuccessFactors accordion topBar buttons (which misuse type="submit") and nav/header links
          const isAccordionBar =
            el.classList.contains('rcmFormSectionTopBar') ||
            el.classList.contains('topBar') ||
            /:topBar$/i.test(el.id || '');
          const inHeaderOrNav = Boolean(el.closest('nav, header, [id*="cookie" i], [class*="cookie" i]'));
          const isSubmitAttr = (el.getAttribute('type') || '').toLowerCase() === 'submit';
          const isExplicitSubmitId = /_submitBtn$/i.test(el.id || '');
          const rawTxt = (el.innerText || el.value || el.getAttribute('aria-label') || '')
            .replace(/\s+/g, ' ')
            .trim();
          return { blocked: inHeaderOrNav || isAccordionBar, isSubmitAttr: isSubmitAttr || isExplicitSubmitId, rawTxt };
        })
        .catch(() => ({ blocked: true }));
      if (meta.blocked) continue;
      const rawTxt = meta.rawTxt || '';
      const txt = rawTxt.toLowerCase();
      if (!rawTxt && !meta.isSubmitAttr) continue;
      if (excludeRx.test(txt)) continue;
      if (/^(spara|save)$/i.test(rawTxt)) continue;
      // Exclude wizard step progression buttons (Nästa / Fortsätt / Next / Continue)
      if (WIZARD_NEXT_RX.test(rawTxt)) continue;
      // For non-type="submit" elements (like SuccessFactors <button type="button">Ansök</button>), require clean submit label
      if (!meta.isSubmitAttr && !SUBMIT_TEXT_RX.test(rawTxt)) continue;

      if (highPriorityRx.test(txt)) {
        return { frame, btn, text: rawTxt };
      }
      if (!fallbackMatch) {
        fallbackMatch = { frame, btn, text: rawTxt };
      }
    }
  }
  return fallbackMatch;
}

async function clickNextWizardButton(page, stepNum, pushStep) {
  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    const candidates = frame.locator(
      'button, input[type="button"], input[type="submit"], a[role="button"]'
    );
    const count = Math.min(80, await candidates.count().catch(() => 0));
    for (let i = 0; i < count; i++) {
      const btn = candidates.nth(i);
      if (!(await btn.isVisible().catch(() => false))) continue;
      if (!(await btn.isEnabled().catch(() => false))) continue;
      const info = await btn
        .evaluate((el) => {
          let cur = el;
          while (cur && cur !== document.body) {
            if (window.getComputedStyle(cur).pointerEvents === 'none') return { blocked: true, txt: '' };
            cur = cur.parentElement;
          }
          const inCookieOrNav = Boolean(
            el.closest('nav, header, footer, [id*="cookie" i], [class*="cookie" i], [class*="carousel" i], [class*="slider" i]')
          );
          const raw = (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          return { blocked: inCookieOrNav, txt: raw };
        })
        .catch(() => ({ blocked: true, txt: '' }));
      if (info.blocked || !info.txt) continue;
      if (!WIZARD_NEXT_RX.test(info.txt)) continue;

      await btn.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      await btn.click({ timeout: 4000 }).catch(() => {});
      pushStep(`Gick vidare till steg ${stepNum + 1} (${info.txt})`);
      return true;
    }
  }
  return false;
}

async function clickSubmitButtonOnPage(page, pushStep) {
  const found = await findActiveSubmitButton(page);
  if (!found) return false;
  await found.btn.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
  await found.btn.click({ timeout: 4000 }).catch(() => {});
  pushStep(`Klickade på Skicka / Ansök-knapp (${found.text || 'Submit'})`);
  await page.waitForTimeout(2000);

  // If ATS popped a final confirmation modal (e.g. SAP SuccessFactors confirm dialog), confirm it cleanly
  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    const dialogConfirm = frame
      .locator(
        '[role="dialog"] button:has-text("Skicka"), [role="dialog"] button:has-text("Ansök"), [role="dialog"] button:has-text("Bekräfta"), [role="dialog"] button:has-text("OK"), [role="dialog"] button:has-text("Ja"), .sapMDialog button:has-text("OK"), .sapMDialog button:has-text("Ansök"), .ui-dialog button:has-text("OK"), .ui-dialog button:has-text("Ja")'
      )
      .first();
    if (await dialogConfirm.isVisible().catch(() => false)) {
      await dialogConfirm.click({ timeout: 3000 }).catch(() => {});
      pushStep('Bekräftade inskicksdialog');
      await page.waitForTimeout(2000);
      break;
    }
  }

  await page.waitForTimeout(1000);
  return true;
}

async function waitForHandoverCompletion(browser, context, sessionFile, holder, pushStep, initialShotBuf = null) {
  let confirmed = false;
  let confirmedShotBuf = initialShotBuf;

  while (!holder.cancelled && browser.isConnected()) {
    const pages = context.pages().filter((p) => !p.isClosed());
    if (!pages.length) break;

    if (!confirmed) {
      for (const p of pages) {
        const bodyText = await p.evaluate(() => document.body?.innerText || '').catch(() => '');
        if (CONFIRM_RX.test(bodyText)) {
          confirmed = true;
          confirmedShotBuf = (await p.screenshot({ type: 'jpeg', quality: 60, timeout: 4000 }).catch(() => null)) || confirmedShotBuf;
          if (sessionFile) {
            await context.storageState({ path: sessionFile }).catch(() => {});
          }
          pushStep('Kvittens upptäckt i webbläsarfönstret! Du kan stänga fönstret nu.');
          break;
        }
      }
    }

    await new Promise((r) => setTimeout(r, 1200));
  }

  return {
    confirmed,
    screenshotBase64: confirmedShotBuf ? confirmedShotBuf.toString('base64') : ''
  };
}

async function solveCustomComboboxesOnPage(page, payload, pushStep, unansweredOut, passIdx = 0) {
  let answeredCount = 0;
  const placeholderRx =
    /^(|vänligen\s+välj(\s+ett\s+alternativ)?|välj(\s+ett\s+alternativ|\s+alternativ)?\.{0,3}|select(\s+an?\s+option|\s+one)?\.{0,3}|choose(\s+an?\s+option)?\.{0,3}|please\s+select|ingen\s+vald|inget\s+valt|ingen\s+markering|no\s+selection|make\s+a\s+selection|-+|—+)$/i;
  const skipLabelRx = /cookie|språk på sidan|site language|landskod|dial code|country code|telefonkod/i;

  for (let fIdx = 0; fIdx < page.frames().length; fIdx++) {
    const frame = page.frames()[fIdx];
    if (isTrackerFrameUrl(frame.url())) continue;

    const triggers = frame.locator(
      '[role="combobox"], button[aria-haspopup="listbox"], [class*="select__control"], .field button[type="button"], .form-group button[type="button"], [class*="question" i] button[type="button"]'
    );
    const count = Math.min(35, await triggers.count().catch(() => 0));

    for (let i = 0; i < count; i++) {
      const trig = triggers.nth(i);
      if (!(await trig.isVisible().catch(() => false))) continue;

      const meta = await trig
        .evaluate((el) => {
          if (el.getAttribute('data-platssok-combo-done') === '1') return { skip: true };
          if (el.closest('nav, header, footer, .rcmUserLangDropDown, .userInfoMenu, [id*="cookie" i], [class*="cookie" i]')) {
            return { skip: true };
          }
          let cur = el;
          while (cur && cur !== document.body) {
            if (window.getComputedStyle(cur).pointerEvents === 'none') return { skip: true };
            cur = cur.parentElement;
          }
          if (el.tagName === 'SELECT') return { skip: true };
          if (el.tagName === 'INPUT' && el.closest('[class*="select__control"]')) return { skip: true };
          const isExplicitCombo =
            el.getAttribute('role') === 'combobox' ||
            el.getAttribute('aria-haspopup') === 'listbox' ||
            /select__control/i.test(el.className || '');

          const currentText = (
            el.value ||
            el.querySelector('[class*="singleValue"], [class*="value"], span')?.innerText ||
            el.innerText ||
            ''
          )
            .replace(/\s+/g, ' ')
            .trim();
          if (
            !isExplicitCombo &&
            !/^(vänligen\s+välj(\s+ett\s+alternativ)?|välj(\s+ett\s+alternativ|\s+alternativ)?\.{0,3}|select(\s+an?\s+option|\s+one)?\.{0,3}|choose(\s+an?\s+option)?\.{0,3}|please\s+select)$/i.test(
              currentText
            )
          ) {
            return { skip: true };
          }

          let label = '';
          if (el.id) {
            label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText || '';
          }
          if (!label) {
            const labelledBy = el.getAttribute('aria-labelledby');
            if (labelledBy) {
              label = labelledBy
                .split(/\s+/)
                .map((id) => document.getElementById(id)?.innerText || '')
                .join(' ')
                .trim();
            }
          }
          if (!label) label = el.getAttribute('aria-label') || '';
          if (!label) {
            const box = el.closest('.RCMFormField, fieldset, .form-group, .field, [class*="question" i], [class*="field" i], div');
            const lblEl = box?.querySelector('legend, label, h3, h4, p');
            if (lblEl && !el.contains(lblEl)) label = lblEl.innerText || '';
          }
          label = label.replace(/\s+/g, ' ').trim().slice(0, 260);

          const required =
            el.getAttribute('aria-required') === 'true' ||
            Boolean(el.required) ||
            /\*|obligatorisk|required/i.test(label);

          return {
            skip: false,
            currentText,
            label,
            required,
            ariaControls: el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '',
            isCascading: Boolean(el.closest('.sfCascadingPicklist'))
          };
        })
        .catch(() => ({ skip: true }));

      if (meta.skip) continue;
      if (!meta.label || skipLabelRx.test(meta.label)) continue;
      // Already filled with a real value (not placeholder)
      if (meta.currentText && !placeholderRx.test(meta.currentText)) {
        await trig.evaluate((el) => el.setAttribute('data-platssok-combo-done', '1')).catch(() => {});
        continue;
      }

      const comboId = `combo_${passIdx}_${fIdx}_${i}`;
      await trig.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});

      const extractListboxOptions = async () =>
        frame
          .evaluate(
            ({ controlsId, placeholderPattern }) => {
              const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
              const rx = new RegExp(placeholderPattern, 'i');
              let root = controlsId ? document.getElementById(controlsId) : null;
              const isRootVisible =
                root &&
                (root.getBoundingClientRect().width > 0 || root.getBoundingClientRect().height > 0) &&
                window.getComputedStyle(root).display !== 'none' &&
                window.getComputedStyle(root).visibility !== 'hidden';
              if (!isRootVisible) root = null;

              const selector = root
                ? '[role="option"], li, [class*="select__option"]'
                : '[role="listbox"] [role="option"], [role="option"], [class*="select__option"]';
              const nodes = Array.from((root || document).querySelectorAll(selector));
              const out = [];
              for (let idx = 0; idx < nodes.length && out.length < 300; idx++) {
                const el = nodes[idx];
                const st = window.getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                const r = el.getBoundingClientRect();
                if (!root && r.width === 0 && r.height === 0) continue;
                const txt = clean(el.innerText || el.textContent || '');
                if (!txt || rx.test(txt)) continue;
                out.push({ domIdx: idx, text: txt });
              }
              return { scoped: Boolean(root), selector, items: out };
            },
            { controlsId: meta.ariaControls, placeholderPattern: placeholderRx.source }
          )
          .catch(() => ({ scoped: false, selector: '[role="option"]', items: [] }));

      // For SAP UI5 paginated picklists, clicking the sibling chevron button reliably opens the popup listbox
      const openedViaChevron = await trig
        .evaluate((el) => {
          const btn = el.parentElement?.querySelector('button[id$=":_selectButton"], button.rcmpaginatedselectbutton');
          if (btn) {
            btn.click();
            return true;
          }
          return false;
        })
        .catch(() => false);
      if (!openedViaChevron) {
        await trig.click({ timeout: 3000 }).catch(() => {});
      }
      await page.waitForTimeout(380);

      let extractedOpts = await extractListboxOptions();
      if (!extractedOpts.items?.length && openedViaChevron) {
        await trig.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(380);
        extractedOpts = await extractListboxOptions();
      }

      const visibleOptions = extractedOpts.items || [];
      if (visibleOptions.length < 1) {
        // Leave unmarked so Pass 2 can retry if a cascading parent picklist unlocks this dropdown's options!
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(120);
        continue;
      }

      const optionTexts = visibleOptions.map((o) => o.text);
      let chosenIdx = -1;
      let aiReason = '';

      // Priority 0: Authoritative Profile Settings (Körkort / Truckkort) on 2-option Ja/Nej comboboxes
      if (optionTexts.length === 2) {
        const hasYesNo = optionTexts.some((o) => isBooleanOption(o, 'ja')) && optionTexts.some((o) => isBooleanOption(o, 'nej'));
        if (hasYesNo) {
          const authFact = decideAuthoritativeFactBoolean(meta.label, payload);
          if (authFact.matched && authFact.answer) {
            chosenIdx = optionTexts.findIndex((o) => isBooleanOption(o, authFact.answer));
          }
        }
      }

      // Priority A: customQA (searches ALL options including 100+ country lists)
      if (chosenIdx < 0) {
        const qaHit = matchCustomQAForOptions(meta.label, optionTexts, payload.customQA || []);
        if (qaHit?.matched && qaHit.indices.length) {
          chosenIdx = qaHit.indices[0];
        }
      }

      // Priority B: deterministic select rules (e.g. "Sverige" at idx 79, "Personnummer", "Nej")
      if (chosenIdx < 0) {
        const ruleAns = matchSelectAnswer(meta.label, payload);
        if (ruleAns) {
          chosenIdx = findOptionIndexForAnswer(ruleAns, optionTexts);
        }
      }

      // Priority C: 2-option Ja/Nej boolean rules
      if (chosenIdx < 0 && optionTexts.length === 2) {
        const hasYesNo = optionTexts.some((o) => isBooleanOption(o, 'ja')) && optionTexts.some((o) => isBooleanOption(o, 'nej'));
        if (hasYesNo) {
          const decision = decideBooleanAnswer(meta.label, payload);
          if (decision.matched && decision.answer) {
            chosenIdx = optionTexts.findIndex((o) => isBooleanOption(o, decision.answer));
          }
        }
      }

      // Priority D: Gemini AI form solver (cap options sent to AI at 35)
      if (chosenIdx < 0 && typeof payload.solveQuestionsWithAI === 'function') {
        const aiOptions = optionTexts.slice(0, 35);
        const aiRes = await payload
          .solveQuestionsWithAI([
            { id: comboId, type: 'select', question: meta.label, required: meta.required, options: aiOptions }
          ])
          .catch(() => ({ answers: new Map() }));
        const ans = aiRes?.answers?.get(comboId);
        if (ans?.status === 'answered' && ans.selectedOptionIndices?.length) {
          chosenIdx = ans.selectedOptionIndices[0];
        } else if (ans?.reason) {
          aiReason = ans.reason;
        }
      }

      await trig
        .evaluate((el, qid) => {
          el.setAttribute('data-platssok-combo-done', '1');
          el.setAttribute('data-platssok-qbox', qid);
        }, comboId)
        .catch(() => {});

      if (chosenIdx >= 0 && chosenIdx < visibleOptions.length) {
        const targetDomIdx = visibleOptions[chosenIdx].domIdx;
        const safeId = String(meta.ariaControls || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const optLocator = extractedOpts.scoped
          ? frame.locator(`[id="${safeId}"]`).locator(extractedOpts.selector).nth(targetDomIdx)
          : frame.locator(extractedOpts.selector).nth(targetDomIdx);
        await optLocator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        const clicked = await optLocator.click({ timeout: 3000 }).then(() => true).catch(() => false);
        if (!clicked) {
          // Fallback click via DOM if scroll container clipped hit-test
          await optLocator.evaluate((el) => el.click()).catch(() => {});
        }
        await page.waitForTimeout(meta.isCascading ? 650 : 220);
        answeredCount++;
      } else {
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(120);
        if (meta.required && !unansweredOut.some((u) => u.question === meta.label)) {
          unansweredOut.push({
            id: comboId,
            question: meta.label,
            type: 'select',
            required: true,
            options: optionTexts.slice(0, 20),
            reason: aiReason || 'Kunde inte besvara rullgardinsmeny säkert från din profil.'
          });
        }
      }
    }
  }

  if (answeredCount > 0) {
    pushStep(`Valde alternativ i ${answeredCount} moderna rullgardinsmenyer (ARIA/React)`);
  }
  return answeredCount;
}

async function dismissCookieBannerOnPage(page) {
  const selector = [
    'button:has-text("Jag samtycker")',
    'button:has-text("Samtyck")',
    'button:has-text("Acceptera alla")',
    'button:has-text("Godkänn alla")',
    'button:has-text("Tillåt alla")',
    'button:has-text("Accept all")',
    'button:has-text("Acceptera")',
    'button:has-text("Godkänn")',
    'button:has-text("Accept")',
    'button:has-text("I agree")',
    '.fc-cta-consent',
    '[class*="cookie" i] button:has-text("OK")'
  ].join(', ');

  for (const frame of page.frames()) {
    if (isTrackerFrameUrl(frame.url())) continue;
    const candidates = frame.locator(selector);
    const count = Math.min(8, await candidates.count().catch(() => 0));
    for (let i = 0; i < count; i++) {
      const btn = candidates.nth(i);
      if (!(await btn.isVisible().catch(() => false))) continue;
      const isConsent = await btn
        .evaluate((el) => {
          const inConsentRoot = Boolean(
            el.closest(
              '.fc-consent-root, .fc-dialog-container, [id*="cookie" i], [class*="cookie" i], [class*="consent" i], [id*="cmp" i], [class*="gdpr" i], [role="dialog"]'
            )
          );
          // Avoid clicking an application form's submit button unless inside a CMP/cookie dialog
          if (el.closest('form') && !inConsentRoot) return false;
          const txt = (el.innerText || el.value || el.getAttribute('aria-label') || '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
          if (/hantera|manage|inställningar|settings|avvisa|neka|reject|decline|lista över/i.test(txt)) return false;
          return (
            inConsentRoot ||
            /^(jag samtycker|samtyck|acceptera alla|godkänn alla|tillåt alla|accept all|i agree|consent)$/i.test(txt)
          );
        })
        .catch(() => false);
      if (!isConsent) continue;
      await btn.click({ timeout: 2500 }).catch(() => {});
      await page.waitForTimeout(450);
      return true;
    }
  }
  return false;
}

export class AutoApplyEngine {
  constructor(sessionFile) {
    this.sessionFile = sessionFile;
    this.activeHolder = null;
    this.running = false;
  }

  isRunning() {
    return this.running;
  }

  getSessionStatus() {
    if (!this.sessionFile || !fs.existsSync(this.sessionFile)) {
      return { exists: false, updatedAt: null };
    }
    try {
      const stat = fs.statSync(this.sessionFile);
      return { exists: stat.size > 20, updatedAt: stat.mtime.toISOString() };
    } catch {
      return { exists: false, updatedAt: null };
    }
  }

  clearSavedSessions() {
    if (this.sessionFile && fs.existsSync(this.sessionFile)) {
      fs.rmSync(this.sessionFile, { force: true });
    }
    return { ok: true, exists: false };
  }

  async openLoginSession({ url, label = 'ATS-portal' } = {}) {
    if (this.running) {
      return { ok: false, error: 'En annan webbläsarsession körs redan. Vänta eller stoppa den först.' };
    }
    if (!url || !/^https?:\/\//i.test(url)) {
      return { ok: false, error: 'Ogiltig portal-URL.' };
    }

    this.running = true;
    const holder = { browser: null, filesDir: null, cancelled: false, abortReject: null };
    this.activeHolder = holder;
    try {
      const { browser } = await launchBrowserWithFallback(false);
      holder.browser = browser;
      const ctxOpts = { locale: 'sv-SE', viewport: { width: 1240, height: 840 } };
      if (this.sessionFile && fs.existsSync(this.sessionFile)) {
        ctxOpts.storageState = this.sessionFile;
      }
      const context = await browser.newContext(ctxOpts);
      const page = await context.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});

      let saved = false;
      while (!holder.cancelled && browser.isConnected()) {
        const openPages = context.pages().filter((p) => !p.isClosed());
        if (!openPages.length) break;
        if (this.sessionFile) {
          await context.storageState({ path: this.sessionFile }).then(() => { saved = true; }).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 1800));
      }

      return {
        ok: true,
        saved,
        label,
        savedAt: saved ? new Date().toISOString() : null,
        sessionStatus: this.getSessionStatus()
      };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      if (holder.browser) await holder.browser.close().catch(() => {});
      this.activeHolder = null;
      this.running = false;
    }
  }

  async cancelActiveRun() {
    const holder = this.activeHolder;
    if (!holder) return false;
    holder.cancelled = true;
    if (holder.abortReject) {
      holder.abortReject(new Error('Avbruten av användaren.'));
    }
    if (holder.browser) {
      await holder.browser.close().catch(() => {});
    }
    return true;
  }

  /**
   * Strictly read-only live ATS form crawler for AI-träning 2.0.
   * Opens up to `maxForms` diverse job URLs in headless mode, extracts real screening questions
   * and option labels without ever typing, uploading, or submitting anything.
   */
  async crawlFormQuestions(jobs = [], { maxForms = 12, onProgress } = {}) {
    if (this.running) {
      return { ok: false, error: 'Boten är upptagen med en annan körning.', questions: [], crawledCount: 0, formsFound: 0 };
    }

    // Select diverse web-form URLs (max 2 per domain/employer, skip email-only & Varbi Turnstile)
    const selected = [];
    const perHost = new Map();
    for (const j of Array.isArray(jobs) ? jobs : []) {
      if (selected.length >= maxForms) break;
      const url = j?._applyMeta?.url || j?.application_details?.url || '';
      if (!url || !/^https?:\/\//i.test(url)) continue;
      if (j?._applyMeta?.type === 'email' && !j?.application_details?.url) continue;
      if (/varbi\.com/i.test(url)) continue;
      let host = '';
      try {
        host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
      } catch {
        continue;
      }
      const key = `${host}|${(j.employer?.name || '').toLowerCase()}`;
      if ((perHost.get(key) || 0) >= 1) continue;
      if ((perHost.get(host) || 0) >= 3) continue;
      perHost.set(key, 1);
      perHost.set(host, (perHost.get(host) || 0) + 1);
      selected.push({ url, employer: j.employer?.name || host, headline: j.headline || '' });
    }

    if (!selected.length) {
      return { ok: true, questions: [], crawledCount: 0, formsFound: 0, error: '' };
    }

    const skipStandardRx =
      /^(förnamn|efternamn|namn|e-?post|email|telefon|mobil|phone|adress|gatuadress|postnummer|ort|stad|land|personnummer|cv|meritförteckning|personligt\s+brev|cover\s+letter|linkedin|hemsida|portfolio|samtycke|integritet|gdpr|cookies?|lösenord|password|användarnamn|username)$/i;

    this.running = true;
    const holder = { browser: null, cancelled: false, abortReject: null };
    this.activeHolder = holder;
    const byNorm = new Map();
    let crawledCount = 0;
    let formsFound = 0;
    const overallDeadline = Date.now() + 70000;

    try {
      const { browser } = await launchBrowserWithFallback(true);
      holder.browser = browser;
      const ctxOpts = { locale: 'sv-SE', viewport: { width: 1280, height: 860 } };
      if (this.sessionFile && fs.existsSync(this.sessionFile)) {
        ctxOpts.storageState = this.sessionFile;
      }
      const context = await browser.newContext(ctxOpts);

      for (let idx = 0; idx < selected.length; idx++) {
        if (holder.cancelled || Date.now() > overallDeadline) break;
        const target = selected[idx];
        crawledCount++;
        if (typeof onProgress === 'function') {
          try {
            onProgress({
              current: idx + 1,
              total: selected.length,
              employer: target.employer,
              foundCount: byNorm.size
            });
          } catch {}
        }

        let page = null;
        try {
          page = await context.newPage();
          await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
          await page.waitForTimeout(900);

          // Dismiss cookie banners passively
          const cookieBtn = page
            .locator('button:has-text("Godkänn"), button:has-text("Acceptera"), button:has-text("Accept"), button:has-text("Tillåt alla")')
            .first();
          if (await cookieBtn.isVisible().catch(() => false)) {
            await cookieBtn.click({ timeout: 1500 }).catch(() => {});
            await page.waitForTimeout(300);
          }

          // If landing on a job description page without form fields yet, click one safe Apply entry link
          const initialInputs = await page
            .locator('input:not([type="hidden"]):not([type="search"]), select, textarea, [role="radiogroup"], [role="combobox"]')
            .count()
            .catch(() => 0);
          if (initialInputs < 2) {
            const entry = page
              .locator('a:has-text("Ansök"), a:has-text("Sök jobbet"), a:has-text("Sök tjänsten"), a:has-text("Apply"), button:has-text("Ansök nu"), button:has-text("Sök jobbet")')
              .first();
            if (await entry.isVisible().catch(() => false)) {
              const txt = (await entry.innerText().catch(() => '')).trim();
              if (txt.length <= 40 && !/skicka|submit|spara|mina ansökningar/i.test(txt)) {
                await entry.click({ timeout: 3000 }).catch(() => {});
                await page.waitForLoadState('domcontentloaded', { timeout: 7000 }).catch(() => {});
                await page.waitForTimeout(1000);
              }
            }
          }

          await expandCollapsedSectionsOnPage(page, () => {});

          let pageHadFormQs = false;
          for (let fIdx = 0; fIdx < page.frames().length; fIdx++) {
            const frame = page.frames()[fIdx];
            if (isTrackerFrameUrl(frame.url())) continue;

            // 1. Standard radios, checkbox groups, selects, text/textarea screening questions
            const qs = await extractUnansweredQuestionsInFrame(frame, fIdx, 0).catch(() => []);
            // 2. Also scrape visible ARIA/UI5 combobox labels & already-rendered listbox options passively
            const comboQs = await frame
              .evaluate(() => {
                const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
                const out = [];
                for (const el of document.querySelectorAll('[role="combobox"], button[aria-haspopup="listbox"]')) {
                  const r = el.getBoundingClientRect();
                  if (r.width === 0 && r.height === 0) continue;
                  const ctrlId = el.getAttribute('aria-controls') || '';
                  let label = clean(el.getAttribute('aria-label') || '');
                  if (!label && el.id) {
                    const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
                    if (lbl) label = clean(lbl.innerText);
                  }
                  if (!label) {
                    const box = el.closest('.RCMFormField, .field, .form-group, fieldset, div');
                    const lbl = box?.querySelector('label, legend');
                    if (lbl) label = clean(lbl.innerText);
                  }
                  label = label.replace(/^\*+\s*|\s*\*+$/g, '').trim();
                  if (!label || label.length < 5 || label.length > 220) continue;
                  let opts = [];
                  if (ctrlId) {
                    const lb = document.getElementById(ctrlId);
                    if (lb) {
                      opts = Array.from(lb.querySelectorAll('[role="option"]'))
                        .map((o) => clean(o.textContent || ''))
                        .filter((t) => t && !/^(ingen markering|välj|select)/i.test(t))
                        .slice(0, 8);
                    }
                  }
                  out.push({ question: label, options: opts, required: true });
                }
                return out;
              })
              .catch(() => []);

            for (const q of [...qs, ...comboQs]) {
              const rawText = String(q?.question || '')
                .replace(/^\*+\s*|\s*\*+$/g, '')
                .replace(/\s+/g, ' ')
                .trim();
              if (rawText.length < 6 || rawText.length > 220) continue;
              if (skipStandardRx.test(rawText)) continue;
              if (/cookie|språk på sidan|site language|landskod|personnummer\s+från\s+land|typ\s+av\s+personnummer|ange\s+personnummer/i.test(rawText)) continue;

              pageHadFormQs = true;
              const normKey = rawText
                .toLowerCase()
                .replace(/[?!.:,;()*"'–—-]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
              if (!normKey) continue;

              const cleanOpts = (Array.isArray(q.options) ? q.options : [])
                .map((o) => String(o || '').trim())
                .filter((o) => o && o.length <= 80 && !/^(välj|select|ingen markering|--)/i.test(o))
                .slice(0, 8);

              if (!byNorm.has(normKey)) {
                byNorm.set(normKey, {
                  question: rawText,
                  options: cleanOpts,
                  required: !!q.required,
                  count: 1,
                  sampleEmployer: target.employer,
                  source: 'live-form'
                });
              } else {
                const existing = byNorm.get(normKey);
                existing.count++;
                if (!existing.options.length && cleanOpts.length) existing.options = cleanOpts;
              }
            }
          }
          if (pageHadFormQs) formsFound++;
        } catch {
          // Non-fatal: skip unreachable or slow form
        } finally {
          if (page) await page.close().catch(() => {});
        }
      }

      const questions = [...byNorm.values()].sort((a, b) => b.count - a.count).slice(0, 40);
      return { ok: true, questions, crawledCount, formsFound, cancelled: holder.cancelled, error: '' };
    } catch (err) {
      return { ok: false, questions: [...byNorm.values()], crawledCount, formsFound, cancelled: holder.cancelled, error: err.message };
    } finally {
      if (holder.browser) await holder.browser.close().catch(() => {});
      this.activeHolder = null;
      this.running = false;
    }
  }

  async run(payload, { onStep } = {}) {
    if (this.running) {
      return {
        submitted: false,
        confirmed: false,
        cancelled: false,
        statusLabel: 'Upptagen',
        error: 'En annan auto-ansökan körs redan. Vänta tills den är klar eller stoppa den först.',
        steps: [],
        unansweredQuestions: [],
        formSnapshot: [],
        screenshotBase64: ''
      };
    }

    if (!payload?.url) {
      return {
        submitted: false,
        confirmed: false,
        cancelled: false,
        statusLabel: 'Saknar ansökningslänk',
        error: 'Jobbannonsen saknar en giltig webbadress för ansökan.',
        steps: [],
        unansweredQuestions: [],
        formSnapshot: [],
        screenshotBase64: ''
      };
    }

    this.running = true;
    const holder = { browser: null, filesDir: null, cancelled: false, abortReject: null };
    this.activeHolder = holder;
    const steps = [];
    const unansweredQuestions = [];
    const pushStep = (msg) => {
      steps.push(msg);
      if (typeof onStep === 'function') {
        try {
          onStep(msg, [...steps]);
        } catch {}
      }
    };

    let timer;
    const isHandover = Boolean(payload.handover);
    const runHeadless = isHandover ? false : payload.headless !== false;
    try {
      const cancelOrTimeout = new Promise((_, reject) => {
        holder.abortReject = reject;
        if (!isHandover) {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Tidsgräns (${JOB_TIMEOUT_MS / 1000}s) överskreds — sidan svarade inte eller krävde manuellt steg.`
                )
              ),
            JOB_TIMEOUT_MS
          );
        }
      });

      const innerPromise = (async () => {
        const files = writeTempFiles(payload);
        holder.filesDir = files.dir;

        const { browser, engineName } = await launchBrowserWithFallback(runHeadless);
        holder.browser = browser;
        pushStep(
          `Startade ${engineName} (${isHandover ? 'interaktivt fönster — ingen tidsgräns' : runHeadless ? 'bakgrund' : 'synligt fönster'})`
        );
        if (payload.cvProfileLabel && payload.cvFileName) {
          pushStep(`CV-profil: ${payload.cvProfileLabel} (${payload.cvFileName})`);
        }

        const ctxOpts = { locale: 'sv-SE', viewport: { width: 1280, height: 860 } };
        if (this.sessionFile && fs.existsSync(this.sessionFile)) {
          ctxOpts.storageState = this.sessionFile;
        }
        const context = await browser.newContext(ctxOpts);
        let page = await context.newPage();
        page.setDefaultTimeout(6500);

        await page.goto(payload.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.waitForTimeout(1600);
        pushStep(`Öppnade ${page.url()}`);

        const finishInHandoverMode = async (reasonMsg) => {
          if (this.sessionFile) {
            await context.storageState({ path: this.sessionFile }).catch(() => {});
          }
          const initialShot = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 4000 }).catch(() => null);
          pushStep(reasonMsg);
          const handoverRes = await waitForHandoverCompletion(
            browser,
            context,
            this.sessionFile,
            holder,
            pushStep,
            initialShot
          );
          return {
            submitted: handoverRes.confirmed,
            confirmed: handoverRes.confirmed,
            cancelled: false,
            handoverCompleted: true,
            statusLabel: handoverRes.confirmed ? 'Bekräftad & skickad' : 'Slutförd manuellt',
            error: '',
            steps,
            unansweredQuestions,
            formSnapshot: [],
            screenshotBase64: handoverRes.screenshotBase64
          };
        };

        const manualGateEarly = await detectManualGate(page);
        if (manualGateEarly) {
          if (isHandover) {
            return await finishInHandoverMode(
              `${manualGateEarly} Fönstret hålls öppet tills du loggat in/skickat och stängt det.`
            );
          }
          const shotBuf = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 4000 }).catch(() => null);
          return {
            submitted: false,
            confirmed: false,
            requiresManual: true,
            cancelled: false,
            statusLabel: 'Kräver manuell åtgärd',
            error: manualGateEarly,
            steps,
            unansweredQuestions,
            formSnapshot: [],
            screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
          };
        }

        await dismissCookieBannerOnPage(page);

        let attemptedAxfoodLogin = false;
        for (let step = 0; step < 2; step++) {
          if (holder.cancelled) throw new Error('Avbruten av användaren.');
          await dismissCookieBannerOnPage(page);
          const axRes = await handleAxfoodLogin(page, payload, pushStep);
          if (axRes.attempted) attemptedAxfoodLogin = true;
          const alreadyOnAppForm = await page
            .evaluate(() => {
              if (/career_ns=job_application/i.test(location.href)) return true;
              const isVis = (el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 || r.height > 0;
              };
              const hasAppInputs = Array.from(
                document.querySelectorAll('input[type="email"], input[type="file"], textarea')
              ).some(isVis);
              if (hasAppInputs) return true;
              const txt = document.body?.innerText || '';
              return /utöka alla avsnitt|expand all sections/i.test(txt);
            })
            .catch(() => false);
          if (alreadyOnAppForm) break;

          const applyCandidates = page.locator(
            [
              'a:has-text("Ansök om jobbet")',
              'button:has-text("Ansök om jobbet")',
              'a:has-text("Sök det här jobbet")',
              'button:has-text("Sök det här jobbet")',
              'a:has-text("Sök jobbet")',
              'button:has-text("Sök jobbet")',
              'a:has-text("Sök tjänsten")',
              'button:has-text("Sök tjänsten")',
              'a:has-text("Ansök nu")',
              'button:has-text("Ansök nu")',
              'a:has-text("Ansök")',
              'button:has-text("Ansök")',
              'a:has-text("Sök här")',
              'button:has-text("Sök här")',
              'a:has-text("Apply now")',
              'button:has-text("Apply now")',
              'a:has-text("Apply")',
              'button:has-text("Apply")'
            ].join(', ')
          );
          const candCount = Math.min(20, await applyCandidates.count().catch(() => 0));
          let applyBtn = null;
          for (let ci = 0; ci < candCount; ci++) {
            const cand = applyCandidates.nth(ci);
            if (!(await cand.isVisible().catch(() => false))) continue;
            const okCand = await cand
              .evaluate((el) => {
                if (el.closest('nav, header, .fc-consent-root, [class*="cookie" i], [id*="cookie" i]')) return false;
                const t = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (/ansökningar|linkedin|logga in|sign in|lediga jobb|^sök jobb$/i.test(t)) return false;
                return (
                  /^(ansök(\s+om\s+jobbet|\s+nu|\s+här)?|sök(\s+det\s+här)?\s+(jobbet|tjänsten)|sök\s+här|apply(\s+now|\s+for\s+this\s+job)?)$/i.test(t) ||
                  /ansök om|apply now|ansök nu|sök det här jobbet|sök jobbet|sök tjänsten/.test(t)
                );
              })
              .catch(() => false);
            if (okCand) {
              applyBtn = cand;
              break;
            }
          }
          if (!applyBtn) break;

          const popupPromise = context.waitForEvent('page', { timeout: 3000 }).catch(() => null);
          await applyBtn.click({ timeout: 3500 }).catch(() => {});
          const popup = await popupPromise;
          if (popup) {
            page = popup;
            page.setDefaultTimeout(6500);
            await page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {});
          }
          await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
          await page.waitForTimeout(1000);
          await dismissCookieBannerOnPage(page);
          pushStep(`Klickade vidare till ansökningsformulär (${page.url()})`);
        }

        const manualGateMid = await detectManualGate(page);
        if (manualGateMid) {
          if (isHandover) {
            return await finishInHandoverMode(
              `${manualGateMid} Fönstret hålls öppet tills du slutfört och stängt det.`
            );
          }
          const shotBuf = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 4000 }).catch(() => null);
          return {
            submitted: false,
            confirmed: false,
            requiresManual: true,
            cancelled: false,
            statusLabel: 'Kräver manuell åtgärd',
            error: manualGateMid,
            steps,
            unansweredQuestions,
            formSnapshot: [],
            screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
          };
        }

        const axPost = await handleAxfoodLogin(page, payload, pushStep);
        if (axPost.attempted) attemptedAxfoodLogin = true;

        const loginWallMsg = await detectLoginWall(page, {
          attemptedAxfoodLogin,
          hasAxfoodCreds: Boolean(payload.axfoodEmail && payload.axfoodPassword)
        });
        if (loginWallMsg) {
          if (isHandover) {
            return await finishInHandoverMode(
              `${loginWallMsg} Fönstret hålls öppet tills du loggat in, skickat och stängt det.`
            );
          }
          const shotBuf = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 4000 }).catch(() => null);
          return {
            submitted: false,
            confirmed: false,
            requiresManual: true,
            cancelled: false,
            statusLabel: 'Kräver inloggning',
            error: loginWallMsg,
            steps,
            unansweredQuestions,
            formSnapshot: [],
            screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
          };
        }

        // Expand any collapsed ATS accordion sections (e.g. SAP SuccessFactors "+ Utöka alla avsnitt") before filling
        await expandCollapsedSectionsOnPage(page, pushStep);
        // Upload fresh CV & tailored cover letter into SAP SuccessFactors "Mina dokument" if present
        await uploadSuccessFactorsDocuments(page, files, pushStep);

        // Multi-step ATS wizard loop (handles single-page forms AND multi-step wizards like Varbi, ReachMee, Workday, Jobylon)
        let totalFilled = 0;
        let frameByQid = new Map();
        let globalPassCounter = 0;
        let confirmedDuringWizard = false;

        for (let wizardStep = 0; wizardStep < MAX_WIZARD_STEPS; wizardStep++) {
          if (holder.cancelled) throw new Error('Avbruten av användaren.');

          let stepFilled = 0;
          for (const frame of page.frames()) {
            if (holder.cancelled) throw new Error('Avbruten av användaren.');
            stepFilled += await fillStandardFieldsInFrame(frame, payload, files, pushStep);
          }
          totalFilled += stepFilled;
          if (stepFilled > 0) {
            pushStep(
              wizardStep === 0
                ? `Fyllde i ${stepFilled} standardfält & bilagor`
                : `Steg ${wizardStep + 1}: fyllde i ${stepFilled} fält & bilagor`
            );
          }

          // 2-Pass Progressive Form Unlock Flow (handles Teamtailor's gated `pointer-events-none` sections):
          for (let pass = 0; pass < 2; pass++) {
            if (holder.cancelled) throw new Error('Avbruten av användaren.');
            const resPass = await solveAllScreeningQuestionsHybrid(
              page,
              payload,
              pushStep,
              unansweredQuestions,
              globalPassCounter++
            );
            for (const [k, v] of resPass.frameByQid.entries()) frameByQid.set(k, v);
            await solveCustomComboboxesOnPage(page, payload, pushStep, unansweredQuestions, globalPassCounter);
            await page.waitForTimeout(700);
            // Re-run contact fields, cover letter & GDPR consent on newly unlocked sections
            await ensureUnlockedStandardFields(page, payload, pushStep);
            if (pass === 0 && unansweredQuestions.some((q) => q.required)) break;
          }

          // Stop advancing if required screening questions remain unanswered
          if (unansweredQuestions.some((q) => q.required)) break;

          // If a real final Submit button is already visible & active, stop wizard progression and proceed to Submit / Handover
          const activeSubmit = await findActiveSubmitButton(page);
          if (activeSubmit) break;

          // Check if there is a multi-step "Nästa" / "Fortsätt" / "Next" button
          const beforeSig = await page
            .evaluate(() => `${location.href}::${(document.body?.innerText || '').slice(0, 600)}`)
            .catch(() => '');
          const advanced = await clickNextWizardButton(page, wizardStep + 1, pushStep);
          if (!advanced) break;

          await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {});
          await page.waitForTimeout(1000);

          const afterText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
          if (CONFIRM_RX.test(afterText)) {
            confirmedDuringWizard = true;
            pushStep('Kvittens bekräftad på sidan');
            break;
          }
          const afterSig = `${page.url()}::${afterText.slice(0, 600)}`;
          if (afterSig === beforeSig) break;
        }

        const unknownRequired = unansweredQuestions.filter((q) => q.required);

        // Final pre-submit guard: verify contact fields/consent/cover letter were not cleared by async CV parsing
        await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});
        await ensureUnlockedStandardFields(page, payload, pushStep, 'Återställde %d kontaktuppgifter före inskick');

        // Interactive Handover mode: leave browser open so user can review, answer any final items, solve CAPTCHA, and click Submit
        if (isHandover) {
          if (confirmedDuringWizard) {
            if (this.sessionFile) await context.storageState({ path: this.sessionFile }).catch(() => {});
            const shotBuf = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 4000 }).catch(() => null);
            return {
              submitted: true,
              confirmed: true,
              cancelled: false,
              handoverCompleted: true,
              statusLabel: 'Bekräftad & skickad',
              error: '',
              steps,
              unansweredQuestions,
              formSnapshot: [],
              screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
            };
          }
          if (unknownRequired.length > 0) {
            const firstQ = unknownRequired[0];
            const qFrame = frameByQid.get(firstQ.id);
            if (qFrame) {
              await qFrame
                .locator(`[data-platssok-qbox="${firstQ.id}"]`)
                .first()
                .scrollIntoViewIfNeeded({ timeout: 2000 })
                .catch(() => {});
            }
          }
          return await finishInHandoverMode(
            unknownRequired.length > 0
              ? `Formuläret är förifyllt (${unknownRequired.length} frågor kvar). Slutför och skicka i webbläsarfönstret — stäng det när du är klar.`
              : 'Formuläret är förifyllt! Granska och klicka Skicka i webbläsarfönstret — stäng fönstret när du är klar.'
          );
        }

        if (unknownRequired.length > 0 && payload.autoSubmit) {
          pushStep(`Stannade säkert före inskick — ${unknownRequired.length} obligatoriska frågor kräver ditt svar`);
          // Scroll first unanswered required question into view for a clear screenshot
          const firstQ = unknownRequired[0];
          const qFrame = frameByQid.get(firstQ.id);
          if (qFrame) {
            await qFrame
              .locator(`[data-platssok-qbox="${firstQ.id}"]`)
              .first()
              .scrollIntoViewIfNeeded({ timeout: 2000 })
              .catch(() => {});
          }
          const { formSnapshot } = await extractValidationErrorsAndSnapshot(page);
          const shotBuf = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 5000 }).catch(() => null);
          const qList = unknownRequired
            .slice(0, 3)
            .map((q) => `"${q.question}"`)
            .join(', ');

          return {
            submitted: false,
            confirmed: false,
            cancelled: false,
            statusLabel: 'Behöver dina svar',
            error: `Kunde inte svara säkert på ${unknownRequired.length} obligatoriska frågor: ${qList}. Spara svar i Sökta jobb så minns boten dem nästa gång.`,
            steps,
            unansweredQuestions,
            formSnapshot,
            screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
          };
        }

        let submitted = confirmedDuringWizard;
        let confirmed = confirmedDuringWizard;
        let error = '';

        if (!confirmed) {
          if (payload.autoSubmit) {
            submitted = await clickSubmitButtonOnPage(page, pushStep);
            if (!submitted) {
              error = 'Formuläret fylldes i men boten hittade ingen aktiv Skicka/Ansök-knapp.';
            }
          } else {
            pushStep('Auto-submit är avstängt — formuläret fylldes i utan att skickas');
          }
        }

        let formSnapshot = [];
        if (confirmed) {
          submitted = true;
        } else if (submitted) {
          let outcome = await waitForPostSubmitOutcome(page, 9500);
          if (outcome.confirmed) {
            confirmed = true;
            submitted = true;
            if (!confirmedDuringWizard) pushStep('Kvittens bekräftad på sidan');
          } else {
            let diag = outcome.diag;
            if (diag.errors.length && payload.autoSubmit && !unansweredQuestions.some((q) => q.required)) {
              // If validation failed because async JS/Turbo reset contact/consent fields or phone format was rejected, refill once and retry Submit
              const hasPhoneErr = /giltigt telefonnummer|invalid phone|valid phone|phone number/i.test(
                diag.errors.join(' ')
              );
              const altPhone = hasPhoneErr ? normalizePhoneForRetry(payload.phone) : '';
              const refilled = await ensureUnlockedStandardFields(
                page,
                payload,
                pushStep,
                'Återställde %d saknade kontaktuppgifter efter valideringsfel',
                { forcePhoneValue: altPhone }
              );
              if (refilled > 0) {
                const retried = await clickSubmitButtonOnPage(page, pushStep);
                if (retried) {
                  outcome = await waitForPostSubmitOutcome(page, 9500);
                  if (outcome.confirmed) {
                    confirmed = true;
                    submitted = true;
                    pushStep('Kvittens bekräftad på sidan');
                  } else {
                    diag = outcome.diag;
                  }
                }
              }
            }
            if (!confirmed) {
              formSnapshot = diag.formSnapshot;
              if (diag.errors.length) {
                submitted = false;
                error = 'Valideringsfel på sidan: ' + diag.errors.join(' | ');
              }
            }
          }
        } else {
          const pageText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
          if (CONFIRM_RX.test(pageText)) {
            confirmed = true;
            submitted = true;
            if (!confirmedDuringWizard) pushStep('Kvittens bekräftad på sidan');
          } else {
            const diag = await extractValidationErrorsAndSnapshot(page);
            formSnapshot = diag.formSnapshot;
          }
        }

        if (this.sessionFile) {
          await context.storageState({ path: this.sessionFile }).catch(() => {});
        }
        let pendingTest = false;
        let pendingTestUrl = '';
        if (confirmed || submitted) {
          const postInfo = await page
            .evaluate(() => {
              const txt = document.body?.innerText || '';
              const link = Array.from(document.querySelectorAll('a[href]')).find((a) =>
                /genomför\s*test|utvärdering|assessment|start.*test/i.test((a.innerText || a.textContent || '').trim())
              );
              return { txt, testHref: link?.href || '' };
            })
            .catch(() => ({ txt: '', testHref: '' }));
          if (detectPendingAssessment(postInfo.txt)) {
            pendingTest = true;
            pendingTestUrl = postInfo.testHref || page.url() || '';
            pushStep('Obs: Arbetsgivaren väntar på att du genomför ett test/utvärdering');
          }
        }
        const shotBuf = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 5000 }).catch(() => null);

        return {
          submitted,
          confirmed,
          pendingTest,
          pendingTestUrl,
          cancelled: false,
          statusLabel: confirmed
            ? pendingTest
              ? 'Bekräftad — Test väntar'
              : 'Bekräftad & skickad'
            : submitted
              ? 'Skickad'
              : !payload.autoSubmit
                ? 'Ifylld (ej skickad)'
                : 'Valideringsfel / Ej skickad',
          error,
          steps,
          unansweredQuestions,
          formSnapshot,
          screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
        };
      })();

      return await Promise.race([innerPromise, cancelOrTimeout]);
    } catch (err) {
      const userClosedHandover =
        isHandover &&
        /target page, context or browser has been closed|browser has been closed/i.test(err?.message || '');
      if (userClosedHandover) {
        return {
          submitted: false,
          confirmed: false,
          cancelled: true,
          handoverCompleted: true,
          statusLabel: 'Stängd av användaren',
          error: '',
          steps,
          unansweredQuestions,
          formSnapshot: [],
          screenshotBase64: ''
        };
      }
      return {
        submitted: false,
        confirmed: false,
        cancelled: holder.cancelled,
        statusLabel: holder.cancelled ? 'Stoppad' : 'Timeout / Fel',
        error: err.message,
        steps: steps.length ? steps : ['Avbröts automatiskt för att inte fastna.'],
        unansweredQuestions,
        formSnapshot: [],
        screenshotBase64: ''
      };
    } finally {
      clearTimeout(timer);
      if (holder.browser) await holder.browser.close().catch(() => {});
      if (holder.filesDir) fs.rmSync(holder.filesDir, { recursive: true, force: true });
      this.activeHolder = null;
      this.running = false;
    }
  }
}
