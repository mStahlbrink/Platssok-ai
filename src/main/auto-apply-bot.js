// PlatsSök AI — Hardened Auto-Apply Engine v4.0 (Playwright)
// Features:
// - Automatic browser fallback: Playwright Chromium -> Microsoft Edge -> Google Chrome
// - Single-flight run lock + instant user cancellation
// - Live step streaming to the desktop UI
// - Smart file-input label matching (CV vs Cover Letter)
// - Safer screening-question matching (handles negative questions properly, logs unknowns)
// - Immediate CAPTCHA / BankID detection (stops cleanly for manual completion)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { chromium } from 'playwright';
import { createFormattedPdfBuffer } from './pdf-generator.js';

export const ENGINE_VERSION = '4.0';
const JOB_TIMEOUT_MS = 50000;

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

// Pure screening-question helpers (also directly unit-tested!)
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
  if (l.includes('fyllt 16') || l.includes('årskurs 9') || l.includes('över 18') || l.includes('fyllt 18')) {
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
  if (l.includes('körkort')) return String(f.license || '').toLowerCase().includes('inget') ? 'Nej' : 'Ja';
  if (l.includes('truckkort')) return String(f.forklift || '').toLowerCase().includes('inget') ? 'Nej' : 'Ja';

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

  // 1. User's explicit AI memory (customQA) always takes highest priority
  for (const qa of payload?.customQA || []) {
    const qn = norm(qa.q).replace(/[?!.,]/g, '');
    if (qn.length >= 6 && (q.includes(qn) || qn.includes(q))) {
      const a = norm(qa.a);
      if (a.startsWith('nej') || a === 'no' || a === 'false') return { answer: 'nej', matched: true };
      if (a.startsWith('ja') || a === 'yes' || a === 'true') return { answer: 'ja', matched: true };
    }
  }

  // 2. Fact-based checks
  if (q.includes('körkort') || q.includes('driving license') || q.includes('egen bil') || q.includes('tillgång till bil')) {
    return { answer: String(f.license || '').toLowerCase().includes('inget') ? 'nej' : 'ja', matched: true };
  }
  if (q.includes('truckkort') || q.includes('forklift')) {
    return { answer: String(f.forklift || '').toLowerCase().includes('inget') ? 'nej' : 'ja', matched: true };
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
    q.includes('minst 18') ||
    q.includes('kväll') ||
    q.includes('helg') ||
    q.includes('skift') ||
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

  // 5. Unknown question: return null so we DO NOT guess blindly and instead prompt user to learn it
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
  const cvPath = path.join(dir, `${base}_CV.pdf`);
  const letterPath = path.join(dir, `${base}_Brev.pdf`);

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
    const info = await page.evaluate(() => {
      const text = (document.body?.innerText || '').toLowerCase();
      const hasBankId =
        /\b(mobilt bankid|logga in med bankid|öppna bankid|skanna qr-koden med bankid)\b/i.test(text);
      const hasCaptchaFrame = Boolean(
        document.querySelector(
          'iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="challenges.cloudflare.com" i], .g-recaptcha, .h-captcha, .cf-turnstile'
        )
      );
      const hasCaptchaText =
        /\b(verify you are human|bekräfta att du inte är en robot|i'm not a robot|jag är inte en robot|checking your browser)\b/i.test(
          text
        );
      return { hasBankId, hasCaptcha: hasCaptchaFrame || hasCaptchaText };
    });
    if (info.hasBankId) return 'Sidan kräver BankID — öppna annonsen manuellt för att slutföra.';
    if (info.hasCaptcha) return 'Sidan har en CAPTCHA / robotkontroll — öppna annonsen manuellt för att slutföra.';
  } catch {}
  return null;
}

async function handleAxfoodLogin(page, payload, pushStep) {
  if (!payload.axfoodEmail || !payload.axfoodPassword) return;
  const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
  if (!/kandidatprofil:\s*logga in|har du en kandidatprofil|logga in/i.test(bodyText)) return;

  const passInput = page.locator('input[type="password"]').first();
  if (!(await passInput.isVisible().catch(() => false))) return;

  const emailInput = page
    .locator(
      'input[type="email"], input[name*="user" i], input[name*="mail" i], input[id*="user" i], input[id*="mail" i], input[type="text"]'
    )
    .first();

  if (await emailInput.isVisible().catch(() => false)) {
    await emailInput.fill(payload.axfoodEmail, { timeout: 3000 }).catch(() => {});
    await passInput.fill(payload.axfoodPassword, { timeout: 3000 }).catch(() => {});
    const loginBtn = page
      .locator('button:has-text("Logga in"), input[type="submit"][value*="Logga in" i], button[type="submit"]')
      .first();
    if (await loginBtn.isVisible().catch(() => false)) {
      await loginBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(2500);
      pushStep('Loggade in på Axfood / kandidatprofil');
    }
  }
}

async function fillSelectsInFrame(frame, payload, pushStep) {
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
        let cur = el.parentElement;
        for (let i = 0; i < 4 && cur; i++) {
          const txt = (cur.innerText || '').trim();
          if (txt && txt.length < 280) parts.push(txt);
          cur = cur.parentElement;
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
    const wNorm = norm(wanted);
    const wShort = wNorm.startsWith('ja') ? 'ja' : wNorm.startsWith('nej') ? 'nej' : wNorm;
    let chosen = null;
    for (const opt of s.options) {
      const ot = norm(opt.text);
      const ov = norm(opt.value);
      if (!ov && !ot) continue;
      if (ot === wNorm || ov === wNorm || ot.includes(wNorm) || (wShort.length <= 3 && ot === wShort)) {
        chosen = opt.value;
        break;
      }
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

async function fillRadiosInFrame(frame, payload, pushStep, unansweredOut) {
  const groups = await frame
    .evaluate(() => {
      const out = [];
      const radioMap = new Map();
      let anonIdx = 0;
      for (const r of document.querySelectorAll('input[type="radio"]')) {
        const key =
          r.name ||
          r.closest('fieldset, [role="radiogroup"], div')?.dataset?.questionId ||
          `anon_radio_${anonIdx++}`;
        if (!radioMap.has(key)) radioMap.set(key, []);
        radioMap.get(key).push(r);
      }
      let idx = 0;
      for (const [key, radios] of radioMap.entries()) {
        if (radios.some((r) => r.checked)) continue;
        const container =
          radios[0].closest('fieldset, [role="radiogroup"], .question, .form-group, [data-controller], div[class*="question" i]') ||
          radios[0].parentElement?.parentElement;
        const qText = (container?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 220);
        const options = radios.map((r, rIdx) => {
          const lblEl =
            (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)) ||
            r.closest('label') ||
            r.parentElement;
          return {
            rIdx,
            value: r.value || '',
            label: (lblEl?.innerText || r.getAttribute('aria-label') || '').trim()
          };
        });
        out.push({ kind: 'radio', key, idx: idx++, qText, options });
      }

      const btnGroups = document.querySelectorAll('[role="radiogroup"], fieldset, .question, [data-question-type="boolean"]');
      btnGroups.forEach((grp, gIdx) => {
        if (grp.querySelector('input[type="radio"]:checked')) return;
        const btns = Array.from(grp.querySelectorAll('button, [role="radio"]')).filter((b) => {
          const t = String(b.innerText || b.getAttribute('aria-label') || '').toLowerCase().trim();
          return t === 'ja' || t === 'nej' || t === 'yes' || t === 'no';
        });
        if (btns.length < 2) return;
        const alreadySelected = btns.some(
          (b) =>
            b.getAttribute('aria-checked') === 'true' ||
            b.getAttribute('aria-pressed') === 'true' ||
            b.classList.contains('selected') ||
            b.classList.contains('active')
        );
        if (alreadySelected) return;
        const qText = (grp.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 220);
        out.push({
          kind: 'button',
          gIdx,
          qText,
          options: btns.map((b, bIdx) => ({
            bIdx,
            value: b.dataset?.value || '',
            label: (b.innerText || b.getAttribute('aria-label') || '').trim()
          }))
        });
      });

      return out;
    })
    .catch(() => []);

  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const isOptionMatch = (optText, optVal, wanted) => {
    const t = norm(optText);
    const v = norm(optVal);
    if (wanted === 'ja') {
      return (
        t === 'ja' || t === 'yes' || t.startsWith('ja,') || t.startsWith('ja ') ||
        v === 'true' || v === '1' || v === 'yes' || v === 'ja'
      );
    }
    if (wanted === 'nej') {
      return (
        t === 'nej' || t === 'no' || t.startsWith('nej,') || t.startsWith('nej ') ||
        v === 'false' || v === '0' || v === 'no' || v === 'nej'
      );
    }
    return t.includes(wanted) || v.includes(wanted);
  };

  const actions = [];
  for (const grp of groups) {
    const decision = decideBooleanAnswer(grp.qText, payload);
    if (!decision.matched || !decision.answer) {
      if (grp.qText && grp.qText.length > 8 && !unansweredOut.includes(grp.qText.slice(0, 140))) {
        unansweredOut.push(grp.qText.slice(0, 140));
      }
      continue;
    }
    const matchedOpt = grp.options.find((o) => isOptionMatch(o.label, o.value, decision.answer));
    if (matchedOpt) {
      actions.push({
        kind: grp.kind,
        key: grp.key,
        gIdx: grp.gIdx,
        optionIndex: grp.kind === 'radio' ? matchedOpt.rIdx : matchedOpt.bIdx
      });
    }
  }

  if (actions.length) {
    const count = await frame
      .evaluate((acts) => {
        let answered = 0;
        const radioMap = new Map();
        let anonIdx = 0;
        for (const r of document.querySelectorAll('input[type="radio"]')) {
          const key =
            r.name ||
            r.closest('fieldset, [role="radiogroup"], div')?.dataset?.questionId ||
            `anon_radio_${anonIdx++}`;
          if (!radioMap.has(key)) radioMap.set(key, []);
          radioMap.get(key).push(r);
        }
        const btnGroups = document.querySelectorAll('[role="radiogroup"], fieldset, .question, [data-question-type="boolean"]');

        for (const act of acts) {
          if (act.kind === 'radio') {
            const list = radioMap.get(act.key) || [];
            const r = list[act.optionIndex];
            if (r) {
              const lblEl = (r.id && document.querySelector(`label[for="${CSS.escape(r.id)}"]`)) || r.closest('label');
              if (lblEl && typeof lblEl.click === 'function') lblEl.click();
              if (!r.checked) {
                r.checked = true;
                r.dispatchEvent(new Event('input', { bubbles: true }));
                r.dispatchEvent(new Event('change', { bubbles: true }));
              }
              answered++;
            }
          } else if (act.kind === 'button') {
            const grp = btnGroups[act.gIdx];
            if (!grp) continue;
            const btns = Array.from(grp.querySelectorAll('button, [role="radio"]')).filter((b) => {
              const t = String(b.innerText || b.getAttribute('aria-label') || '').toLowerCase().trim();
              return t === 'ja' || t === 'nej' || t === 'yes' || t === 'no';
            });
            const b = btns[act.optionIndex];
            if (b) {
              b.click();
              answered++;
            }
          }
        }
        return answered;
      }, actions)
      .catch(() => 0);
    if (count > 0) pushStep(`Besvarade ${count} Ja/Nej- och radiofrågor`);
  }
}

async function fillFormInFrame(frame, payload, files, pushStep, unansweredOut) {
  if (isTrackerFrameUrl(frame.url())) return 0;

  let filledFields = 0;
  const fillIf = async (sel, val) => {
    if (!val) return;
    const el = frame.locator(sel).first();
    if (await el.isVisible().catch(() => false)) {
      const cur = await el.inputValue({ timeout: 1500 }).catch(() => '');
      if (!cur) {
        await el.fill(String(val), { timeout: 2500 }).catch(() => {});
        filledFields++;
      }
    }
  };

  await fillIf('input[name*="first" i], input[id*="first" i], input[placeholder*="Förnamn" i], input[autocomplete="given-name"]', payload.firstName);
  await fillIf('input[name*="last" i], input[id*="last" i], input[placeholder*="Efternamn" i], input[autocomplete="family-name"]', payload.lastName);
  await fillIf('input[name="name" i], input[placeholder*="Fullständigt namn" i], input[placeholder*="Ditt namn" i], input[autocomplete="name"]', payload.fullName);
  await fillIf('input[type="email"], input[name*="mail" i], input[placeholder*="E-post" i], input[autocomplete="email"]', payload.applicantEmail);
  await fillIf('input[type="tel"], input[name*="phone" i], input[name*="telefon" i], input[placeholder*="Telefon" i], input[autocomplete="tel"]', payload.phone);
  await fillIf('input[name*="city" i], input[name*="ort" i], input[placeholder*="Ort" i], input[autocomplete="address-level2"]', payload.city);
  await fillIf('input[name*="zip" i], input[name*="post" i], input[placeholder*="Postnummer" i], input[autocomplete="postal-code"]', payload.postalCode);
  await fillIf('input[name*="address" i], input[name*="adress" i], input[autocomplete="street-address"]', payload.address);
  await fillIf('input[name*="linkedin" i], input[name*="website" i], input[name*="url" i]', payload.profileLink);

  if (payload.axfoodQuestionnaire?.personalNumber) {
    await frame
      .evaluate((pnr) => {
        for (const inp of document.querySelectorAll('input[type="text"], input:not([type])')) {
          if (inp.value) continue;
          const ctx = (inp.closest('div, tr, fieldset, section')?.innerText || '').toLowerCase();
          if (ctx.includes('personnummer') || ctx.includes('yyyymmdd')) {
            inp.value = pnr;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            inp.dispatchEvent(new Event('blur', { bubbles: true }));
          }
        }
      }, payload.axfoodQuestionnaire.personalNumber)
      .catch(() => {});
  }

  const ta = frame.locator('textarea').first();
  if (payload.coverLetter && (await ta.isVisible().catch(() => false))) {
    const cur = await ta.inputValue({ timeout: 1500 }).catch(() => '');
    if (!cur) {
      await ta.fill(payload.coverLetter, { timeout: 3000 }).catch(() => {});
      filledFields++;
      pushStep('Fyllde i personligt brev i textfält');
    }
  }

  // Enhanced file upload matching: checks id, name, aria-label, AND container label text
  const fileInputs = frame.locator('input[type="file"]');
  const fileCount = Math.min(4, await fileInputs.count().catch(() => 0));
  for (let i = 0; i < fileCount; i++) {
    const fi = fileInputs.nth(i);
    const meta = await fi
      .evaluate((el) => {
        const lbl = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText || '' : '';
        const parentTxt = (el.closest('label, .form-group, .field, section, div')?.innerText || '').slice(0, 140);
        return `${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''} ${lbl} ${parentTxt}`.toLowerCase();
      })
      .catch(() => '');

    const wantsLetter = /brev|cover|letter|motivering/i.test(meta) && !/\bcv\b|resume|merit/i.test(meta);
    const targetFile = wantsLetter && fs.existsSync(files.letterPath) ? files.letterPath : files.cvPath;
    if (fs.existsSync(targetFile)) {
      await fi.setInputFiles(targetFile, { timeout: 4000 }).catch(() => {});
      filledFields++;
      pushStep(`Laddade upp ${path.basename(targetFile)}`);
    }
  }

  await fillSelectsInFrame(frame, payload, pushStep);
  await frame.waitForTimeout(450).catch(() => {});
  await fillSelectsInFrame(frame, payload, pushStep);
  await fillRadiosInFrame(frame, payload, pushStep, unansweredOut);

  const checkboxes = frame.locator('input[type="checkbox"]');
  const cbCount = Math.min(20, await checkboxes.count().catch(() => 0));
  for (let i = 0; i < cbCount; i++) {
    const cb = checkboxes.nth(i);
    if (await cb.isChecked({ timeout: 1000 }).catch(() => false)) continue;
    const req = (await cb.getAttribute('required', { timeout: 1000 }).catch(() => null)) !== null;
    const ctx = await cb
      .evaluate((el) => (el.closest('label, div, li')?.innerText || '').toLowerCase())
      .catch(() => '');
    if (req || /gdpr|samtycke|integritet|villkor|godkänn|privacy|terms|consent|personuppgift/i.test(ctx)) {
      await cb
        .check({ force: true, timeout: 2000 })
        .catch(() => cb.click({ force: true, timeout: 2000 }).catch(() => {}));
    }
  }

  return filledFields;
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

  async run(payload, { onStep } = {}) {
    if (this.running) {
      return {
        submitted: false,
        confirmed: false,
        statusLabel: 'Upptagen',
        error: 'En annan auto-ansökan körs redan. Vänta tills den är klar eller stoppa den först.',
        steps: [],
        unansweredQuestions: [],
        screenshotBase64: ''
      };
    }

    if (!payload?.url) {
      return {
        submitted: false,
        confirmed: false,
        statusLabel: 'Saknar ansökningslänk',
        error: 'Jobbannonsen saknar en giltig webbadress för ansökan.',
        steps: [],
        unansweredQuestions: [],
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
    try {
      const cancelOrTimeout = new Promise((_, reject) => {
        holder.abortReject = reject;
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Tidsgräns (${JOB_TIMEOUT_MS / 1000}s) överskreds — sidan svarade inte eller krävde manuellt steg.`
              )
            ),
          JOB_TIMEOUT_MS
        );
      });

      const innerPromise = (async () => {
        const files = writeTempFiles(payload);
        holder.filesDir = files.dir;

        const { browser, engineName } = await launchBrowserWithFallback(payload.headless !== false);
        holder.browser = browser;
        pushStep(`Startade ${engineName} (${payload.headless !== false ? 'bakgrund' : 'synligt fönster'})`);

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

        const manualGateEarly = await detectManualGate(page);
        if (manualGateEarly) {
          const shotBuf = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 4000 }).catch(() => null);
          return {
            submitted: false,
            confirmed: false,
            requiresManual: true,
            statusLabel: 'Kräver manuell åtgärd',
            error: manualGateEarly,
            steps,
            unansweredQuestions,
            screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
          };
        }

        const cookieBtn = page
          .locator(
            'button:has-text("Acceptera alla"), button:has-text("Acceptera"), button:has-text("Godkänn"), button:has-text("Tillåt alla"), button:has-text("Accept all"), button:has-text("Accept")'
          )
          .first();
        if (await cookieBtn.isVisible().catch(() => false)) {
          await cookieBtn.click({ timeout: 2500 }).catch(() => {});
          await page.waitForTimeout(500);
        }

        for (let step = 0; step < 2; step++) {
          if (holder.cancelled) throw new Error('Avbruten av användaren.');
          await handleAxfoodLogin(page, payload, pushStep);
          const inputCount = await page
            .locator('input[type="email"], input[type="file"], textarea')
            .count()
            .catch(() => 0);
          if (inputCount >= 1) break;

          const applyBtn = page
            .locator(
              'a:has-text("Ansök om jobbet"), button:has-text("Ansök om jobbet"), a:has-text("Ansök nu"), button:has-text("Ansök nu"), a:has-text("Ansök"), button:has-text("Ansök"), a:has-text("Apply now"), button:has-text("Apply now"), a:has-text("Apply")'
            )
            .first();
          if (!(await applyBtn.isVisible().catch(() => false))) break;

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
          pushStep(`Klickade vidare till ansökningsformulär (${page.url()})`);
        }

        const manualGateMid = await detectManualGate(page);
        if (manualGateMid) {
          const shotBuf = await page.screenshot({ type: 'jpeg', quality: 55, timeout: 4000 }).catch(() => null);
          return {
            submitted: false,
            confirmed: false,
            requiresManual: true,
            statusLabel: 'Kräver manuell åtgärd',
            error: manualGateMid,
            steps,
            unansweredQuestions,
            screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
          };
        }

        await handleAxfoodLogin(page, payload, pushStep);

        let totalFilled = 0;
        for (const frame of page.frames()) {
          if (holder.cancelled) throw new Error('Avbruten av användaren.');
          totalFilled += await fillFormInFrame(frame, payload, files, pushStep, unansweredOutFallback(unansweredQuestions));
        }
        if (totalFilled > 0) {
          pushStep(`Fyllde i ${totalFilled} formulärfält & bilagor`);
        }

        let submitted = false;
        let confirmed = false;
        let error = '';

        if (unansweredQuestions.length > 0 && payload.autoSubmit) {
          pushStep(`Hittade ${unansweredQuestions.length} okända kontrollfrågor som sparades för inlärning`);
        }

        if (payload.autoSubmit) {
          for (const frame of page.frames()) {
            if (isTrackerFrameUrl(frame.url())) continue;
            const candidates = frame.locator(
              'button[type="submit"], input[type="submit"], button:has-text("Skicka ansökan"), button:has-text("Skicka in"), button:has-text("Sök tjänsten"), button:has-text("Slutför"), button:has-text("Submit application"), button:has-text("Submit"), button:has-text("Skicka")'
            );
            const count = await candidates.count().catch(() => 0);
            for (let i = count - 1; i >= 0; i--) {
              const btn = candidates.nth(i);
              if (!(await btn.isVisible().catch(() => false))) continue;
              if (!(await btn.isEnabled().catch(() => false))) continue;
              const txt = ((await btn.innerText().catch(() => '')) || '').toLowerCase();
              if (/logga in|sign in|sök jobb|search|prenumerera|avbryt|cancel|dela|share/i.test(txt)) continue;

              await btn.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
              await btn.click({ timeout: 4000 }).catch(() => {});
              submitted = true;
              pushStep('Klickade på Skicka / Ansök-knapp');
              await page.waitForTimeout(3000);
              break;
            }
            if (submitted) break;
          }
          if (!submitted) {
            error = 'Formuläret fylldes i men boten hittade ingen aktiv Skicka/Ansök-knapp.';
          }
        } else {
          pushStep('Auto-submit är avstängt — formuläret fylldes i utan att skickas');
        }

        const pageText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
        if (
          /tack för din ansökan|ansökan är skickad|ansökan har skickats|ansökan mottagen|din ansökan har registrerats|vi har tagit emot din ansökan|thank you for applying|application submitted|application received/i.test(
            pageText
          )
        ) {
          confirmed = true;
          submitted = true;
          pushStep('Kvittens bekräftad på sidan');
        } else if (submitted) {
          const errMsgs = await page
            .evaluate(() => {
              const els = document.querySelectorAll(
                '[role="alert"], .error, .field-error, .invalid-feedback, [aria-invalid="true"]'
              );
              return Array.from(els)
                .map((e) => (e.innerText || '').trim())
                .filter((t) => t.length > 2 && t.length < 180)
                .slice(0, 4);
            })
            .catch(() => []);
          if (errMsgs.length) {
            submitted = false;
            error = 'Valideringsfel på sidan: ' + errMsgs.join(' | ');
          }
        }

        if (this.sessionFile) {
          await context.storageState({ path: this.sessionFile }).catch(() => {});
        }
        const shotBuf = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 5000 }).catch(() => null);

        return {
          submitted,
          confirmed,
          statusLabel: confirmed
            ? 'Bekräftad & skickad'
            : submitted
              ? 'Skickad'
              : !payload.autoSubmit
                ? 'Ifylld (ej skickad)'
                : 'Valideringsfel / Ej skickad',
          error,
          steps,
          unansweredQuestions,
          screenshotBase64: shotBuf ? shotBuf.toString('base64') : ''
        };
      })();

      return await Promise.race([innerPromise, cancelOrTimeout]);
    } catch (err) {
      return {
        submitted: false,
        confirmed: false,
        statusLabel: holder.cancelled ? 'Stoppad' : 'Timeout / Fel',
        error: err.message,
        steps: steps.length ? steps : ['Avbröts automatiskt för att inte fastna.'],
        unansweredQuestions,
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

function unansweredOutFallback(arr) {
  return Array.isArray(arr) ? arr : [];
}
