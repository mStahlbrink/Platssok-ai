import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import http from 'node:http';
import {
  createFormattedPdfBuffer,
  wrapTextToLines,
  extractTextFromPdfBufferFallback
} from '../src/main/pdf-generator.js';
import { isJobRealisticForProfile, detectAtsPlatform } from '../src/main/cv-filter.js';
import { buildJobSearchParams, deduplicateJobs, classifyApplicationMethod } from '../src/main/jobtech-service.js';
import { haversineKm } from '../src/main/geocoder.js';
import { estimateTransitMinutes, fallbackCommuteFromCrowFlies } from '../src/main/commute-service.js';
import { createApplicationEmlBuffer, buildGmailComposeUrl } from '../src/main/eml-generator.js';
import {
  parseGeminiJson,
  normalizeAiFormAnswers,
  normalizeBatchJobScores,
  scoreBatchJobsWithAI,
  detectCoverLetterCliches,
  extractRecentOpenings
} from '../src/main/gemini-service.js';
import {
  AutoApplyEngine,
  decideBooleanAnswer,
  matchSelectAnswer,
  matchCustomQAForOptions,
  findOptionIndexForAnswer,
  parseBooleanAnswer,
  makeShortName,
  detectBrowserEngine,
  detectPendingAssessment,
  normalizePhoneForRetry
} from '../src/main/auto-apply-bot.js';
import { DesktopStorage, buildActivityReportCsv, keywordMatchesText } from '../src/main/storage.js';
import { compareSemver } from '../src/main/semver.js';
import {
  IssueReporter,
  sanitizeText,
  shouldAutoReportFailure
} from '../src/main/issue-reporter.js';
import {
  computeAtsReadiness,
  harvestUnansweredFromHistory,
  detectCustomQAConflicts
} from '../src/main/training-service.js';
import {
  parseExternalJobHtml,
  fetchExternalJobFromUrl,
  extractJobHighlights,
  extractRecruiterContacts
} from '../src/main/external-job-service.js';

test('PDF generator preserves Swedish åäöÅÄÖ via WinAnsiEncoding and wraps long paragraphs across pages', () => {
  const longPara =
    'Hej! Jag söker jobb i Östergötland och är väldigt engagerad i kundservice, försäljning, kassa och lager. '.repeat(
      35
    );
  const lines = wrapTextToLines(longPara, 80);
  assert.ok(lines.length > 20, 'Should wrap long text into many lines');
  assert.ok(
    lines.every((l) => l.length <= 84),
    'Wrapped lines must stay within page margin'
  );

  const buf = createFormattedPdfBuffer(`TEST RUBRIK\n\n${longPara}`);
  const str = buf.toString('latin1');
  assert.ok(str.startsWith('%PDF-1.4'), 'Must emit valid PDF 1.4 header');
  assert.ok(str.includes('/Encoding /WinAnsiEncoding'), 'Must declare WinAnsiEncoding for Swedish chars');
  assert.ok(str.includes('\\366'), 'Must encode ö (0xF6 -> octal 366)');
  assert.ok(str.includes('\\344'), 'Must encode ä (0xE4 -> octal 344)');
  assert.ok(str.includes('\\326'), 'Must encode Ö (0xD6 -> octal 326)');
  assert.ok(str.includes('%%EOF'), 'Must emit valid EOF trailer');
});

test('CV realism filter blocks senior/licensed roles and respects license & forklift settings', () => {
  const noLicenseProfile = { license: 'Inget körkort', forklift: 'Inget truckkort' };
  const withLicenseProfile = { license: 'B-körkort', forklift: 'Truckkort A+B' };

  assert.equal(isJobRealisticForProfile({ headline: 'Legitimerad sjuksköterska' }, noLicenseProfile), false);
  assert.equal(isJobRealisticForProfile({ headline: 'Senior Backend Developer' }, noLicenseProfile), false);
  assert.equal(isJobRealisticForProfile({ headline: 'Butiksmedarbetare', driving_license_required: false }, noLicenseProfile), true);
  assert.equal(isJobRealisticForProfile({ headline: 'Budbilsförare', driving_license_required: true }, noLicenseProfile), false);
  assert.equal(isJobRealisticForProfile({ headline: 'Budbilsförare', driving_license_required: true }, withLicenseProfile), true);
  assert.equal(isJobRealisticForProfile({ headline: 'Truckförare lager' }, noLicenseProfile), false);
  assert.equal(isJobRealisticForProfile({ headline: 'Truckförare lager' }, withLicenseProfile), true);
});

test('JobTech helpers build params, deduplicate jobs, and classify web vs email ads', () => {
  const params = buildJobSearchParams({
    q: 'butik',
    regions: ['oLT3_Q9p_3nn'],
    categories: ['R8da_MNr_C2S'], // legacy ID should map cleanly
    published: '7',
    remote: true,
    limit: 50
  });
  assert.equal(params.get('q'), 'butik');
  assert.equal(params.get('region'), 'oLT3_Q9p_3nn');
  assert.equal(params.get('occupation-field'), 'RPTn_bxG_ExZ');
  assert.equal(params.get('remote'), 'true');
  assert.ok(params.get('published-after'));

  const deduped = deduplicateJobs([
    { id: '1', headline: 'Kassapersonal', employer: { name: 'ICA' }, workplace_address: { municipality: 'Norrköping' } },
    { id: '2', headline: 'Kassapersonal', employer: { name: 'ICA' }, workplace_address: { municipality: 'Norrköping' } },
    { id: '3', headline: 'Lagerarbetare', employer: { name: 'PostNord' }, workplace_address: { municipality: 'Linköping' } }
  ]);
  assert.equal(deduped.length, 2);

  assert.equal(
    classifyApplicationMethod({ id: 'a', application_details: { url: 'https://example.com/apply' } }).type,
    'web'
  );
  assert.equal(
    classifyApplicationMethod({ id: 'b', application_details: { email: 'jobs@example.se' } }).type,
    'email'
  );
});

test('Gemini JSON parser extracts JSON inside markdown code fences, prose, or trailing-comma / unquoted-key responses', () => {
  assert.deepEqual(parseGeminiJson('```json\n[{"id":"1","score":95,}]\n```'), [{ id: '1', score: 95 }]);
  assert.deepEqual(parseGeminiJson('Här är resultatet:\n{ok: true,}\nTack!'), { ok: true });
  // Regression: string literals with ", key:" must NOT be corrupted by key-quoting repair
  assert.deepEqual(
    parseGeminiJson(
      '[\n  {\n    "id": "q_0",\n    "status": "unknown",\n    "reason": "Kandidaten bor i Linköping, ort: okänd {typ: test}", // comment\n  },\n]'
    ),
    [{ id: 'q_0', status: 'unknown', reason: 'Kandidaten bor i Linköping, ort: okänd {typ: test}' }]
  );
});

test('Auto-apply screening question rules handle facts, negative questions, customQA, and unknown safety', () => {
  const payload = {
    facts: { license: 'Inget körkort', forklift: 'Inget truckkort', salutation: 'Herr', workPermit: 'Ja' },
    axfoodQuestionnaire: { workedInAxfoodBefore: 'Nej', groceryExperience: '1-Ingen erfarenhet', salesAndServiceExperience: '3-Längre än 1 år' },
    customQA: [{ q: 'Har du truckkort eller traverskort?', a: 'Nej' }]
  };

  assert.deepEqual(decideBooleanAnswer('Har du B-körkort?', payload), { answer: 'nej', matched: true });
  assert.deepEqual(decideBooleanAnswer('Har du tidigare arbetat hos oss?', payload), { answer: 'nej', matched: true });
  assert.deepEqual(decideBooleanAnswer('Är du under 18 år?', payload), { answer: 'nej', matched: true });
  assert.deepEqual(decideBooleanAnswer('Har du arbetstillstånd i Sverige?', payload), { answer: 'ja', matched: true });
  // Unknown sensitive question must NOT blindly answer "ja"
  assert.deepEqual(decideBooleanAnswer('Har du tillgång till egen motorsåg och licens klass C?', payload), {
    answer: null,
    matched: false
  });

  assert.equal(matchSelectAnswer('Har du erfarenhet av sälj och service?', payload), '3-Längre än 1 år');
  assert.equal(matchSelectAnswer('Har du tidigare arbetat i Axfoodkoncernen?', payload), 'Nej');
  assert.equal(makeShortName('Anna Lindqvist'), 'Anna_L');

  const engine = detectBrowserEngine();
  assert.equal(typeof engine.available, 'boolean');
});

test('DesktopStorage performs atomic read/write for profile, settings, applied jobs, screenshots, and CV PDF', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'platssok-test-'));
  try {
    const store = new DesktopStorage(tmpDir);
    store.saveProfile({ name: 'Test Användare', city: 'Linköping', apiKey: 'test-key-123' });
    const loaded = store.loadProfile();
    assert.equal(loaded.name, 'Test Användare');
    assert.equal(loaded.apiKey, 'test-key-123');

    const cv = store.ensureCvPdf(loaded);
    assert.ok(fs.existsSync(cv.filePath));
    assert.ok(cv.sizeKb >= 1);

    const rec = store.upsertAppliedJob({
      jobId: 'job-42',
      headline: 'Servicevärd',
      employer: 'Hotell AB',
      status: 'confirmed',
      screenshotBase64: Buffer.from('fakejpg').toString('base64')
    });
    assert.ok(rec.screenshotPath && fs.existsSync(rec.screenshotPath));
    assert.equal(store.getScreenshotBase64('job-42'), Buffer.from('fakejpg').toString('base64'));

    const backup = store.exportBackup();
    assert.equal(backup.profile.name, 'Test Användare');
    assert.equal(backup.appliedJobs.length, 1);

    store.clearAppliedJobs();
    assert.equal(store.loadAppliedJobs().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SemVer comparator handles release version ordering accurately', () => {
  assert.equal(compareSemver('4.0.1', '4.0.0'), 1);
  assert.equal(compareSemver('v4.0.12', '4.0.2'), 1);
  assert.equal(compareSemver('4.0.0', '4.0.0'), 0);
  assert.equal(compareSemver('4.0.1', '4.1.0'), -1);
});

test('Custom Q&A option matching and AI form answer normalization handle multi-select checkboxes and age brackets', () => {
  const qaHit = matchCustomQAForOptions(
    'Vilken åldersgrupp tillhör du?*',
    ['Under 18 år', '18-19 år', '20 år eller äldre'],
    [{ q: 'Vilken åldersgrupp tillhör du?', a: '20 år eller äldre' }]
  );
  assert.deepEqual(qaHit, { matched: true, indices: [2], textValue: '' });

  const questions = [
    { id: 'q_0', type: 'checkbox-group', required: true, options: ['April - September', 'Maj - Augusti', 'Mitten av juni - Mitten av augusti'] },
    { id: 'q_1', type: 'radio', required: true, options: ['Under 18 år', '18-19 år', '20 år eller äldre'] },
    { id: 'q_2', type: 'radio', required: true, options: ['Ja', 'Nej'] }
  ];
  const normalized = normalizeAiFormAnswers(
    [
      { id: 'q_0', status: 'answered', selectedOptionIndices: [0, 1, 2], reason: 'Flexibel' },
      { id: 'q_1', status: 'answered', selectedOptionIndices: [2, 1], reason: '23 år' },
      { id: 'q_2', status: 'unknown', selectedOptionIndices: [], reason: 'Annan ort' }
    ],
    questions
  );
  assert.deepEqual(normalized.get('q_0').selectedOptionIndices, [0, 1, 2]);
  assert.deepEqual(normalized.get('q_1').selectedOptionIndices, [2]); // radio clamped to single choice
  assert.equal(normalized.get('q_2').status, 'unknown');
});

test('IssueReporter scrubs PII/secrets and filters BankID/CAPTCHA from auto-reporting', () => {
  const scrubbed = sanitizeText(
    'Kontakt: test.user@example.com tel 070-123 45 67 pnr 19990101-1234 key AIzaSyA12345678901234567890'
  );
  assert.ok(!scrubbed.includes('test.user@example.com'));
  assert.ok(!scrubbed.includes('070-123 45 67'));
  assert.ok(!scrubbed.includes('19990101-1234'));
  assert.ok(!scrubbed.includes('AIzaSyA'));

  assert.equal(shouldAutoReportFailure({ status: 'failed', requiresManual: false, cancelled: false }), true);
  assert.equal(shouldAutoReportFailure({ status: 'manual', requiresManual: true, cancelled: false }), false);
  assert.equal(shouldAutoReportFailure({ status: 'failed', requiresManual: false, cancelled: true }), false);
  assert.equal(shouldAutoReportFailure({ status: 'manual', requiresManual: false, cancelled: false, handoverCompleted: true }), false);

  const tmpInbox = fs.mkdtempSync(path.join(os.tmpdir(), 'platssok-inbox-'));
  try {
    const reporter = new IssueReporter(tmpInbox);
    const saved = reporter.saveReport({
      job: { id: 'fc-1', headline: 'Receptionist', employer: 'First Camp', url: 'https://career.firstcamp.se/jobs/1' },
      result: { status: 'failed', errorReason: 'Måste anges', steps: ['Öppnade sida'] },
      screenshotBase64: Buffer.from('fakejpg').toString('base64')
    });
    assert.ok(fs.existsSync(saved.jsonPath));
    assert.ok(fs.existsSync(saved.screenshotPath));
    assert.equal(reporter.listPending().length, 1);
  } finally {
    fs.rmSync(tmpInbox, { recursive: true, force: true });
  }
});

test('AutoApplyEngine solves First Camp multi-checkbox & age-group form via Hybrid AI and stops safely on required unknowns', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  const formHtml = `<!DOCTYPE html>
  <html lang="sv"><head><style>.locked { pointer-events: none; opacity: 0.5; }</style></head><body>
    <form id="app-form" novalidate>
      <div class="mb-24"><label>Ladda upp CV* Obligatoriskt</label><input type="file" id="candidate_resume_remote_url" /></div>

      <fieldset id="q_lang">
        <legend>Kan du uttrycka dig obehindrat i tal och skrift på svenska och engelska?* Obligatoriskt</legend>
        <div class="flex"><div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][0][boolean]" value="ja"> Ja</label></div>
        <div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][0][boolean]" value="nej"> Nej</label></div></div>
      </fieldset>

      <fieldset id="q_shifts">
        <legend>Kan du arbeta oregelbundna tider, inklusive kvällar och helger?* Obligatoriskt</legend>
        <div class="flex"><div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][1][boolean]" value="ja"> Ja</label></div>
        <div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][1][boolean]" value="nej"> Nej</label></div></div>
      </fieldset>

      <div id="gated-section" class="locked">
        <input type="text" name="candidate[first_name]" placeholder="Förnamn" />
        <input type="text" name="candidate[last_name]" placeholder="Efternamn" />
        <input type="email" name="candidate[email]" placeholder="E-post" />
        <input type="tel" name="candidate[phone]" placeholder="Telefon" />
        <fieldset id="q_period">
          <legend>Vilken period har du möjlighet att arbeta?* Obligatoriskt</legend>
          <div class="flex"><div class="choice-input-wrapper"><label><input type="checkbox" name="candidate[answers_attributes][2][choices][]" value="apr_sep"> April - September</label></div>
          <div class="choice-input-wrapper"><label><input type="checkbox" name="candidate[answers_attributes][2][choices][]" value="maj_aug"> Maj - Augusti</label></div>
          <div class="choice-input-wrapper"><label><input type="checkbox" name="candidate[answers_attributes][2][choices][]" value="jun_aug"> Mitten av juni - Mitten av augusti</label></div></div>
        </fieldset>

        <fieldset id="q_age">
          <legend>Vissa tjänster har en åldersgräns på 18 eller 20 år. Vilken åldersgrupp tillhör du?* Obligatoriskt</legend>
          <div class="flex"><div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][3][choice]" value="u18"> Under 18 år</label></div>
          <div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][3][choice]" value="18_19"> 18-19 år</label></div>
          <div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][3][choice]" value="20plus"> 20 år eller äldre</label></div></div>
        </fieldset>

        <fieldset id="q_housing">
          <legend>Bor du på orten, eller kan ordna eget boende på orten du söker till?* Obligatoriskt</legend>
          <div class="flex"><div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][4][boolean]" value="ja"> Ja</label></div>
          <div class="choice-input-wrapper"><label><input type="radio" name="candidate[answers_attributes][4][boolean]" value="nej"> Nej</label></div></div>
        </fieldset>

        <div class="question mb-48">
          <label for="service_txt">Beskriv med egna ord vad service/värdskap betyder för dig.* Obligatoriskt</label>
          <textarea id="service_txt" name="candidate[answers_attributes][5][text]"></textarea>
        </div>

        <div class="mb-24"><label>Övriga dokument</label><input type="file" id="candidate_file_remote_url" /></div>

        <div>
          <label for="cover_txt">Personligt brev</label>
          <textarea id="cover_txt" name="candidate[job_applications_attributes][0][cover_letter]"></textarea>
        </div>

        <div class="mb-12">
          <input type="checkbox" id="candidate_consent_given" name="candidate[consent_given]" />
          <span>Obligatoriskt. När jag skickar in min ansökan godkänner jag Integritetspolicy.</span>
        </div>
        <div class="mb-12">
          <input type="checkbox" id="candidate_consent_given_future_jobs" name="candidate[consent_given_future_jobs]" />
          <span>Ja, skicka framtida jobberbjudanden.</span>
        </div>

        <input type="submit" value="Skicka ansökan" />
      </div>
    </form>
    <div id="result"></div>
    <script>
      const form = document.getElementById('app-form');
      const gated = document.getElementById('gated-section');
      const checkUnlock = () => {
        const fd = new FormData(form);
        if (fd.get('candidate[answers_attributes][0][boolean]') && fd.get('candidate[answers_attributes][1][boolean]')) {
          gated.classList.remove('locked');
        }
      };
      form.addEventListener('change', checkUnlock);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const ok = fd.get('candidate[answers_attributes][0][boolean]') === 'ja'
          && fd.get('candidate[answers_attributes][1][boolean]') === 'ja'
          && fd.getAll('candidate[answers_attributes][2][choices][]').length >= 1
          && fd.get('candidate[answers_attributes][3][choice]') === '20plus'
          && fd.get('candidate[answers_attributes][4][boolean]') === 'ja'
          && String(fd.get('candidate[first_name]') || '').trim() === 'Anna'
          && String(fd.get('candidate[last_name]') || '').trim() === 'Lindqvist'
          && String(fd.get('candidate[email]') || '').trim() === 'anna@example.com'
          && String(fd.get('candidate[phone]') || '').trim().length >= 5
          && String(fd.get('candidate[answers_attributes][5][text]') || '').length > 5
          && String(fd.get('candidate[job_applications_attributes][0][cover_letter]') || '').includes('Hej!')
          && document.getElementById('candidate_consent_given').checked
          && !document.getElementById('candidate_consent_given_future_jobs').checked;
        document.getElementById('result').innerText = ok ? 'Tack för din ansökan!' : 'Måste anges';
      });
    </script>
  </body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(formHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    // Scenario 1: 2-pass Teamtailor progressive unlock + multi-checkbox + age bracket + screening textarea + cover letter + GDPR!
    const res1 = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      phone: '070-123 45 67',
      coverLetter: 'Hej! Jag söker tjänsten som receptionist.',
      autoSubmit: true,
      headless: true,
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort' },
      customQA: [],
      solveQuestionsWithAI: async (questions) => {
        const answers = new Map();
        for (const q of questions) {
          if (q.question.includes('period')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [0, 1, 2], textValue: '' });
          } else if (q.question.includes('åldersgrupp')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [2], textValue: '' });
          } else if (q.question.includes('boende')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [0], textValue: '' });
          } else if (q.question.includes('service/värdskap')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [], textValue: 'God service handlar om värme, lyhördhet och att få varje gäst att känna sig välkommen.' });
          }
        }
        return { answers, model: 'mock-gemini', error: '' };
      }
    });
    assert.equal(res1.confirmed, true, `Expected confirmed submit, got: ${res1.error} | steps: ${(res1.steps || []).join(' -> ')}`);
    assert.equal(res1.submitted, true);

    // Scenario 2: AI marks housing as genuinely unknown -> bot stops safely before Submit!
    const res2 = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      coverLetter: 'Hej! Jag söker tjänsten.',
      autoSubmit: true,
      headless: true,
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort' },
      customQA: [],
      solveQuestionsWithAI: async (questions) => {
        const answers = new Map();
        for (const q of questions) {
          if (q.question.includes('period')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [0, 1], textValue: '' });
          } else if (q.question.includes('åldersgrupp')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [2], textValue: '' });
          } else if (q.question.includes('service/värdskap')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [], textValue: 'Varmt bemötande.' });
          } else if (q.question.includes('boende')) {
            answers.set(q.id, { id: q.id, status: 'unknown', selectedOptionIndices: [], textValue: '', reason: 'Annan ort' });
          }
        }
        return { answers, model: 'mock-gemini', error: '' };
      }
    });
    assert.equal(res2.submitted, false);
    assert.equal(res2.statusLabel, 'Behöver dina svar');
    assert.equal(res2.unansweredQuestions.length, 1);
    assert.deepEqual(res2.unansweredQuestions[0].options, ['Ja', 'Nej']);
  } finally {
    server.close();
  }
});

test('AutoApplyEngine recovers contact fields when Teamtailor CV upload/parser resets Personuppgifter (Reports 20-21-58 & 20-22-45)', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  // Simulates First Camp / Teamtailor form where:
  // 1) Personuppgifter inputs are initially visible (not pointer-locked) while GDPR & cover letter unlock after Q1/Q2
  // 2) Uploading a CV triggers an async CV parser (1200ms later) that clears first_name, last_name, email, phone
  // 3) Submitting with empty contact fields displays "Förnamn måste anges | Efternamn måste anges | E-post måste anges | Telefon måste anges"
  const teamtailorHtml = `<!DOCTYPE html>
  <html lang="sv"><head><style>.locked { pointer-events: none; opacity: 0.5; }</style></head><body>
    <form id="tt-form" novalidate>
      <fieldset id="q_lang">
        <legend>Kan du uttrycka dig obehindrat i tal och skrift på svenska och engelska?* Obligatoriskt</legend>
        <label><input type="radio" name="candidate[answers_attributes][0][boolean]" value="ja"> Ja</label>
        <label><input type="radio" name="candidate[answers_attributes][0][boolean]" value="nej"> Nej</label>
      </fieldset>
      <fieldset id="q_shifts">
        <legend>Kan du arbeta oregelbundna tider, inklusive kvällar och helger?* Obligatoriskt</legend>
        <label><input type="radio" name="candidate[answers_attributes][1][boolean]" value="ja"> Ja</label>
        <label><input type="radio" name="candidate[answers_attributes][1][boolean]" value="nej"> Nej</label>
      </fieldset>

      <div id="personal-info">
        <h2>Personuppgifter</h2>
        <div>
          <label for="first_name">Förnamn *</label>
          <input id="first_name" type="text" name="candidate[first_name]" />
          <div class="field-error" id="err_first" style="display:none">Förnamn måste anges</div>
        </div>
        <div>
          <label for="last_name">Efternamn *</label>
          <input id="last_name" type="text" name="candidate[last_name]" />
          <div class="field-error" id="err_last" style="display:none">Efternamn måste anges</div>
        </div>
        <div>
          <label for="email">E-post *</label>
          <input id="email" type="email" name="candidate[email]" />
          <div class="field-error" id="err_email" style="display:none">E-post måste anges</div>
        </div>
        <div>
          <label for="phone">Telefon *</label>
          <input id="phone" type="tel" name="candidate[phone]" placeholder="+46 70 123 45 67" />
          <div class="field-error" id="err_phone" style="display:none">Telefon måste anges</div>
        </div>
        <div class="mb-24"><label for="cv_up">Ladda upp CV *</label><input type="file" id="cv_up" name="candidate[resume]" /></div>
        <div class="mb-24"><label for="other_up">Övriga dokument</label><input type="file" id="other_up" name="candidate[files][]" /></div>
      </div>

      <div id="gated-section" class="locked">
        <div>
          <label for="cover_txt">Personligt brev</label>
          <textarea id="cover_txt" name="candidate[job_applications_attributes][0][cover_letter]"></textarea>
        </div>
        <div class="mb-12">
          <input type="checkbox" id="candidate_consent_given" name="candidate[consent_given]" />
          <span>Obligatoriskt. När jag skickar in min ansökan godkänner jag Integritetspolicy.</span>
        </div>
        <input type="submit" value="Skicka ansökan" />
      </div>
    </form>
    <div id="result"></div>
    <script>
      const form = document.getElementById('tt-form');
      const gated = document.getElementById('gated-section');
      const cvInput = document.getElementById('cv_up');
      let parserClearsRemaining = 1;

      cvInput.addEventListener('change', () => {
        if (cvInput.files && cvInput.files.length > 0 && parserClearsRemaining > 0) {
          parserClearsRemaining--;
          // Async Teamtailor CV-parser reset that clears contact fields after 1.1s
          setTimeout(() => {
            document.getElementById('first_name').value = '';
            document.getElementById('last_name').value = '';
            document.getElementById('email').value = '';
            document.getElementById('phone').value = '';
          }, 1100);
        }
      });

      form.addEventListener('change', () => {
        const fd = new FormData(form);
        if (fd.get('candidate[answers_attributes][0][boolean]') && fd.get('candidate[answers_attributes][1][boolean]')) {
          gated.classList.remove('locked');
        }
      });

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const f = document.getElementById('first_name').value.trim();
        const l = document.getElementById('last_name').value.trim();
        const em = document.getElementById('email').value.trim();
        const ph = document.getElementById('phone').value.trim();
        const cov = document.getElementById('cover_txt').value.trim();
        const gdpr = document.getElementById('candidate_consent_given').checked;

        document.getElementById('err_first').style.display = f ? 'none' : 'block';
        document.getElementById('err_last').style.display = l ? 'none' : 'block';
        document.getElementById('err_email').style.display = em ? 'none' : 'block';
        document.getElementById('err_phone').style.display = ph ? 'none' : 'block';

        if (f && l && em && ph && cov && gdpr) {
          document.getElementById('result').innerText = 'Tack för din ansökan!';
        }
      });
    </script>
  </body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(teamtailorHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      phone: '070-123 45 67',
      coverLetter: 'Hej! Jag söker tjänsten som receptionist hos First Camp.',
      cvPdfBase64: createFormattedPdfBuffer('CV Anna Lindqvist').toString('base64'),
      autoSubmit: true,
      headless: true,
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort' },
      customQA: []
    });
    assert.equal(res.confirmed, true, `Expected confirmed submit despite async CV parser reset, got: ${res.error} | steps: ${(res.steps || []).join(' -> ')}`);
    assert.equal(res.submitted, true);
  } finally {
    server.close();
  }
});

test('GPS radius search params, haversine distance, and EML / Gmail draft generators work cleanly', () => {
  // Norrköping <-> Linköping is ~40 km
  const distKm = haversineKm(58.5877, 16.1924, 58.4108, 15.6214);
  assert.ok(distKm >= 36 && distKm <= 42, `Expected ~39 km, got ${distKm}`);

  const radiusParams = buildJobSearchParams({
    q: 'butik',
    regions: ['oLT3_Q9p_3nn'], // should be ignored when GPS radius is active
    position: { lat: 58.5877, lon: 16.1924 },
    radiusKm: 50,
    offset: 100,
    limit: 100
  });
  assert.equal(radiusParams.get('position'), '58.58770,16.19240');
  assert.equal(radiusParams.get('position.radius'), '50');
  assert.equal(radiusParams.get('region'), null);
  assert.equal(radiusParams.get('offset'), '100');

  const tmpPdf = path.join(os.tmpdir(), `platssok-eml-test-${Date.now()}.pdf`);
  try {
    fs.writeFileSync(tmpPdf, createFormattedPdfBuffer('Test CV med åäö'));
    const eml = createApplicationEmlBuffer({
      to: 'rekrytering@example.se',
      from: 'anna@example.com',
      fromName: 'Anna Lindqvist',
      subject: 'Ansökan: Butiksmedarbetare i Östergötland',
      bodyText: 'Hej!\n\nJag söker gärna tjänsten hos er. Hälsningar Anna (åäö).',
      attachmentPath: tmpPdf,
      attachmentName: 'CV_Anna_Lindqvist.pdf'
    }).toString('utf8');

    assert.ok(eml.includes('X-Unsent: 1'), 'EML must mark draft unsent for desktop mail clients');
    assert.ok(eml.includes('To: rekrytering@example.se'));
    assert.ok(eml.includes('Content-Type: multipart/mixed;'));
    assert.ok(eml.includes('Content-Type: application/pdf; name="CV_Anna_Lindqvist.pdf"'));
    assert.ok(eml.includes('Content-Disposition: attachment; filename="CV_Anna_Lindqvist.pdf"'));

    const gmailUrl = buildGmailComposeUrl({
      to: 'rekrytering@example.se',
      subject: 'Ansökan: Butik',
      body: 'Hej! Bifogar mitt CV.'
    });
    assert.ok(gmailUrl.startsWith('https://mail.google.com/mail/?'));
    assert.ok(gmailUrl.includes('to=rekrytering%40example.se'));
  } finally {
    fs.rmSync(tmpPdf, { force: true });
  }
});

test('DesktopStorage persists hidden jobs, blocked employers, search presets, and seen radar IDs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'platssok-v45-'));
  try {
    const store = new DesktopStorage(tmpDir);
    store.hideJob('ad-101');
    store.blockEmployer('Spambolaget AB');

    assert.equal(store.isJobBlockedOrHidden({ id: 'ad-101', employer: { name: 'ICA' } }), true);
    assert.equal(store.isJobBlockedOrHidden({ id: 'ad-202', employer: { name: 'spambolaget ab' } }), true);
    assert.equal(store.isJobBlockedOrHidden({ id: 'ad-303', employer: { name: 'ICA' } }), false);

    store.unblockEmployer('Spambolaget AB');
    assert.equal(store.isJobBlockedOrHidden({ id: 'ad-202', employer: { name: 'Spambolaget AB' } }), false);

    store.saveSearchPreset({ name: 'Butik 50km', q: 'butik', radiusKm: 50, regions: [], categories: [] });
    const s1 = store.loadSettings();
    assert.equal(s1.savedSearches.length, 1);
    assert.equal(s1.savedSearches[0].radiusKm, 50);

    store.deleteSearchPreset(s1.savedSearches[0].id);
    assert.equal(store.loadSettings().savedSearches.length, 0);

    store.markRadarJobsSeen(['r-1', 'r-2']);
    assert.deepEqual(store.loadSettings().seenRadarJobIds.slice(0, 2), ['r-1', 'r-2']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AutoApplyEngine navigates a 3-step ATS wizard (Nästa -> Fortsätt -> Skicka ansökan)', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  const wizardHtml = `<!DOCTYPE html>
  <html lang="sv"><head><style>.step { display: none; } .step.active { display: block; }</style></head><body>
    <form id="wiz" novalidate>
      <div id="s1" class="step active">
        <h2>Steg 1: Kontaktuppgifter</h2>
        <input type="text" name="first_name" placeholder="Förnamn" />
        <input type="text" name="last_name" placeholder="Efternamn" />
        <input type="email" name="email" placeholder="E-post" />
        <button type="button" id="next1">Nästa steg</button>
      </div>
      <div id="s2" class="step">
        <h2>Steg 2: Kontrollfrågor</h2>
        <fieldset>
          <legend>Har du arbetstillstånd i Sverige?*</legend>
          <label><input type="radio" name="permit" value="ja"> Ja</label>
          <label><input type="radio" name="permit" value="nej"> Nej</label>
        </fieldset>
        <button type="submit" id="next2">Fortsätt</button>
      </div>
      <div id="s3" class="step">
        <h2>Steg 3: Brev &amp; Skicka</h2>
        <label for="cov">Personligt brev</label>
        <textarea id="cov" name="cover_letter"></textarea>
        <label><input type="checkbox" id="gdpr" required /> Jag godkänner integritetspolicyn *</label>
        <button type="submit" id="final-submit">Skicka ansökan</button>
      </div>
    </form>
    <div id="done"></div>
    <script>
      const show = (id) => {
        document.querySelectorAll('.step').forEach((el) => el.classList.remove('active'));
        document.getElementById(id).classList.add('active');
      };
      document.getElementById('next1').addEventListener('click', () => show('s2'));
      document.getElementById('next2').addEventListener('click', (e) => { e.preventDefault(); show('s3'); });
      document.getElementById('wiz').addEventListener('submit', (e) => {
        e.preventDefault();
        if (!document.getElementById('s3').classList.contains('active')) return;
        const fd = new FormData(e.target);
        const ok = fd.get('first_name') === 'Anna'
          && fd.get('email') === 'anna@example.com'
          && fd.get('permit') === 'ja'
          && String(fd.get('cover_letter') || '').includes('Hej')
          && document.getElementById('gdpr').checked;
        document.getElementById('done').innerText = ok ? 'Tack för din ansökan!' : 'Saknar fält';
      });
    </script>
  </body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(wizardHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      phone: '070-123 45 67',
      coverLetter: 'Hej! Jag söker tjänsten via flerstegsformulär.',
      autoSubmit: true,
      headless: true,
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort', workPermit: 'Ja' },
      customQA: []
    });
    assert.equal(res.confirmed, true, `Expected 3-step wizard confirmation, got: ${res.error} | steps: ${(res.steps || []).join(' -> ')}`);
    assert.equal(res.submitted, true);
  } finally {
    server.close();
  }
});

test('Public repository privacy guard blocks real API keys, PII, and local user paths across all source and test files', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const filesToScan = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (['node_modules', 'release', 'issue-reports', '.git', 'legacy'].includes(entry.name)) continue;
        walk(full);
      } else if (/\.(js|cjs|mjs|json|html|css|yml|yaml|md)$/i.test(entry.name)) {
        filesToScan.push(full);
      }
    }
  };
  walk(path.join(repoRoot, 'src'));
  walk(path.join(repoRoot, 'tests'));
  walk(path.join(repoRoot, '.github'));
  filesToScan.push(path.join(repoRoot, 'package.json'));

  const violations = [];
  const allowedKeys = new Set(['AIzaSyA12345678901234567890']);
  const allowedPnr = new Set(['19990101-1234']);

  for (const filePath of filesToScan) {
    if (!fs.existsSync(filePath)) continue;
    const rel = path.relative(repoRoot, filePath);
    const content = fs.readFileSync(filePath, 'utf8');

    for (const m of content.matchAll(/\b(?:AIza[0-9A-Za-z_-]{15,}|AQ\.[0-9A-Za-z._-]{15,})\b/g)) {
      if (!allowedKeys.has(m[0])) violations.push(`${rel}: real API key match`);
    }
    if (/(?:C:\\Users\\|\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+)/i.test(content)) {
      // Allow only this guard test's own regex literal
      if (rel !== path.join('tests', 'core.test.mjs')) {
        violations.push(`${rel}: local user filesystem path`);
      }
    }
    for (const m of content.matchAll(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g)) {
      const domain = m[1].toLowerCase();
      if (!domain.endsWith('example.com') && !domain.endsWith('example.se') && !domain.endsWith('users.noreply.github.com')) {
        violations.push(`${rel}: non-placeholder email (${m[0]})`);
      }
    }
    for (const m of content.matchAll(/\b(?:19|20)\d{6}[-+]\d{4}\b/g)) {
      if (!allowedPnr.has(m[0])) violations.push(`${rel}: personnummer pattern (${m[0]})`);
    }
    for (const m of content.matchAll(/(?:\+46|0)\s*7\d[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}/g)) {
      const digits = m[0].replace(/\D/g, '');
      if (digits !== '0701234567' && digits !== '46701234567') {
        violations.push(`${rel}: non-placeholder Swedish mobile (${m[0]})`);
      }
    }
  }

  const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
  assert.ok(gitignore.includes('issue-reports/'), '.gitignore must ignore issue-reports/');
  assert.ok(gitignore.includes('local-profile-seed.json'), '.gitignore must ignore local-profile-seed.json');

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.ok((pkg.build?.files || []).includes('!issue-reports/**'), 'package.json build must exclude issue-reports');
  assert.deepEqual(violations, [], `Privacy violations detected:\n${violations.join('\n')}`);
});

test('Commute estimator and anti-cliché / variation cover letter helpers work accurately', () => {
  const transitShort = estimateTransitMinutes(6, 2.2);
  assert.ok(transitShort >= 10 && transitShort <= 20, `Short urban transit should be realistic, got ${transitShort}`);
  const transitRegional = estimateTransitMinutes(30, 35);
  assert.ok(transitRegional >= 50 && transitRegional <= 65, `Regional bus transit should include stops/buffer, got ${transitRegional}`);

  const fb = fallbackCommuteFromCrowFlies(25);
  assert.ok(fb.driveMin > 15 && fb.transitMin > fb.driveMin && fb.roadKm >= 25);

  const badLetter = 'Hej! Med stort intresse läste jag er annons. Jag brinner för service och älskar att vara spindeln i nätet.';
  const found = detectCoverLetterCliches(badLetter);
  assert.ok(found.includes('med stort intresse läste jag'));
  assert.ok(found.includes('brinner för'));
  assert.ok(found.includes('spindeln i nätet'));

  const cleanLetter = 'Hej! Jag söker jobbet som butiksmedarbetare hos er i Linköping eftersom jag trivs med högt tempo i kassan och tydlig kundkontakt.';
  assert.deepEqual(detectCoverLetterCliches(cleanLetter), []);

  const openings = extractRecentOpenings(
    [
      { employer: 'PostNord AB', coverLetter: 'Hej!\n\nLagerarbete och tydliga rutiner i ett aktivt team passar mig bra.' },
      { employer: 'First Camp Kolmården AB', coverLetter: 'Hej!\n\nAtt välkomna gäster i receptionen är något jag verkligen gillar. Här är mer text.' }
    ],
    'First Camp Sverige AB'
  );
  assert.equal(openings.length, 2);
  assert.ok(openings[0].includes('välkomna gäster'), 'Same-chain employer opening should be prioritized first');
});

test('AutoApplyEngine solves modern ARIA / React-Select custom role="combobox" dropdowns via rules and Hybrid AI', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  const ariaHtml = `<!DOCTYPE html>
  <html lang="sv"><head><style>.listbox { display: none; border: 1px solid #999; } .listbox.open { display: block; }</style></head><body>
    <form id="aria-form" novalidate>
      <input type="text" name="first_name" placeholder="Förnamn" />
      <input type="text" name="last_name" placeholder="Efternamn" />
      <input type="email" name="email" placeholder="E-post" />

      <div class="field">
        <label id="lbl-exp">Erfarenhet av sälj och service *</label>
        <button type="button" id="cb-exp" role="combobox" aria-labelledby="lbl-exp" aria-haspopup="listbox" aria-expanded="false" aria-required="true">Välj...</button>
        <ul id="lb-exp" role="listbox" class="listbox">
          <li role="option" data-val="none">1-Ingen erfarenhet</li>
          <li role="option" data-val="lt1">2-Mindre än 1 år</li>
          <li role="option" data-val="gt1">3-Längre än 1 år</li>
        </ul>
      </div>

      <div class="field">
        <label id="lbl-shift">Vilket skift föredrar du? *</label>
        <button type="button" id="cb-shift" role="combobox" aria-labelledby="lbl-shift" aria-haspopup="listbox" aria-expanded="false" aria-required="true">Select one</button>
        <ul id="lb-shift" role="listbox" class="listbox">
          <li role="option" data-val="night">Endast natt</li>
          <li role="option" data-val="flex">Flexibel (dag/kväll/helg)</li>
        </ul>
      </div>

      <textarea name="cover_letter" placeholder="Personligt brev"></textarea>
      <label><input type="checkbox" id="gdpr" required /> Jag godkänner integritetspolicy *</label>
      <button type="submit">Skicka ansökan</button>
    </form>
    <div id="out"></div>
    <script>
      const values = { exp: '', shift: '' };
      function wireCombo(btnId, lbId, key) {
        const btn = document.getElementById(btnId);
        const lb = document.getElementById(lbId);
        btn.addEventListener('click', () => {
          document.querySelectorAll('.listbox').forEach((x) => { if (x !== lb) x.classList.remove('open'); });
          lb.classList.toggle('open');
        });
        lb.querySelectorAll('[role="option"]').forEach((opt) => {
          opt.addEventListener('click', () => {
            values[key] = opt.dataset.val;
            btn.textContent = opt.textContent;
            lb.classList.remove('open');
          });
        });
      }
      wireCombo('cb-exp', 'lb-exp', 'exp');
      wireCombo('cb-shift', 'lb-shift', 'shift');
      document.getElementById('aria-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const ok = fd.get('first_name') === 'Anna'
          && fd.get('email') === 'anna@example.com'
          && values.exp === 'gt1'
          && values.shift === 'flex'
          && document.getElementById('gdpr').checked;
        document.getElementById('out').innerText = ok ? 'Tack för din ansökan!' : 'Valideringsfel';
      });
    </script>
  </body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(ariaHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      phone: '070-123 45 67',
      coverLetter: 'Hej! Jag söker tjänsten.',
      autoSubmit: true,
      headless: true,
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort', workPermit: 'Ja' },
      axfoodQuestionnaire: { salesAndServiceExperience: '3-Längre än 1 år' },
      customQA: [],
      solveQuestionsWithAI: async (questions) => {
        const answers = new Map();
        for (const q of questions) {
          if (q.question.includes('skift')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [1], textValue: '' });
          }
        }
        return { answers, model: 'mock-gemini', error: '' };
      }
    });
    assert.equal(res.confirmed, true, `Expected ARIA combobox submit confirmation, got: ${res.error} | steps: ${(res.steps || []).join(' -> ')}`);
    assert.equal(res.submitted, true);
  } finally {
    server.close();
  }
});

test('AutoApplyEngine handles Axfood/SuccessFactors hidden inputs before #username and cleanly detects Varbi Turnstile & login walls', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  // Simulates City Gross / Axfood SAP SuccessFactors login page with hidden isInternalUser/career_email_url inputs before visible #username
  const sfLoginHtml = `<!DOCTYPE html>
  <html lang="sv"><body>
    <h1>Kandidatprofil: Logga in</h1>
    <p>Har du en kandidatprofil? Skapa en kandidatprofil för att söka lediga jobb inom Axfoodkoncernen.</p>
    <form id="sf-login">
      <input type="hidden" name="isInternalUser" id="isInternalUser" value="false" />
      <input type="hidden" name="career_email_url" id="career_email_url" value="" />
      <label for="username">E-post:*</label>
      <input type="text" name="username" id="username" />
      <label for="password">Lösenord:*</label>
      <input type="password" name="password" id="password" />
      <input type="button" id="show_button" value="Visa" />
      <button type="submit">Logga in</button>
    </form>
    <div id="app-wrap" style="display:none">
      <form id="sf-app">
        <input type="text" name="first_name" placeholder="Förnamn" />
        <input type="email" name="email" placeholder="E-post" />
        <textarea name="cover_letter" placeholder="Personligt brev"></textarea>
        <label><input type="checkbox" id="gdpr" required /> Jag godkänner integritetspolicy *</label>
        <button type="submit">Skicka ansökan</button>
      </form>
      <div id="sf-done"></div>
    </div>
    <script>
      document.getElementById('sf-login').addEventListener('submit', (e) => {
        e.preventDefault();
        if (document.getElementById('username').value === 'anna@example.com' && document.getElementById('password').value === 'secret123') {
          document.getElementById('sf-login').style.display = 'none';
          document.getElementById('app-wrap').style.display = 'block';
        }
      });
      document.getElementById('sf-app').addEventListener('submit', (e) => {
        e.preventDefault();
        if (document.getElementById('gdpr').checked) {
          document.getElementById('sf-done').innerText = 'Tack för din ansökan!';
        }
      });
    </script>
  </body></html>`;

  // Simulates Varbi login page with closed-Shadow-DOM Cloudflare Turnstile (cf-turnstile-response hidden input)
  const varbiHtml = `<!DOCTYPE html>
  <html lang="en"><body>
    <h2>Log in to your Varbi account</h2>
    <form id="varbi-login">
      <input type="text" name="username" id="username" placeholder="Write your e-mail address here" />
      <input type="password" name="password" id="inputPassword" placeholder="Password" />
      <input type="hidden" name="cf-turnstile-response" id="cf-chl-widget-response" value="" />
      <button type="submit" id="candidate-login-submit-btn">Log in to your Varbi account</button>
    </form>
  </body></html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(req.url?.includes('varbi') ? varbiHtml : sfLoginHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    // Scenario 1: Axfood/SuccessFactors WITH credentials logs in cleanly past hidden inputs and submits!
    const resOk = await engine.run({
      url: `http://127.0.0.1:${port}/axfood`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      coverLetter: 'Hej! Jag söker tjänsten hos City Gross.',
      axfoodEmail: 'anna@example.com',
      axfoodPassword: 'secret123',
      autoSubmit: true,
      headless: true,
      facts: {},
      customQA: []
    });
    assert.equal(resOk.confirmed, true, `Expected Axfood login + submit, got: ${resOk.error} | steps: ${(resOk.steps || []).join(' -> ')}`);

    // Scenario 2: Axfood/SuccessFactors WITHOUT credentials stops cleanly as login wall (requiresManual: true)
    const resNoCreds = await engine.run({
      url: `http://127.0.0.1:${port}/axfood`,
      firstName: 'Anna',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      coverLetter: 'Hej!',
      axfoodEmail: '',
      axfoodPassword: '',
      autoSubmit: true,
      headless: true,
      facts: {},
      customQA: []
    });
    assert.equal(resNoCreds.requiresManual, true);
    assert.equal(resNoCreds.statusLabel, 'Kräver inloggning');
    assert.ok(resNoCreds.error.includes('Axfood'));

    // Scenario 3: Varbi with Cloudflare Turnstile (cf-turnstile-response) stops cleanly as manual gate
    const resVarbi = await engine.run({
      url: `http://127.0.0.1:${port}/varbi`,
      firstName: 'Anna',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      coverLetter: 'Hej!',
      autoSubmit: true,
      headless: true,
      facts: {},
      customQA: []
    });
    assert.equal(resVarbi.requiresManual, true);
    assert.ok(/CAPTCHA|Cloudflare/i.test(resVarbi.error));
  } finally {
    server.close();
  }
});

test('AutoApplyEngine expands SAP SuccessFactors "+ Utöka alla avsnitt", skips Spara, and clicks non-submit "Ansök" button', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  const sfAppHtml = `<!DOCTYPE html>
  <html lang="sv"><body>
    <header><nav><a role="button" href="#">Mina ansökningar</a><a role="button" href="#">Logga ut</a></nav></header>
    <h1>Butikssäljare, färskvaruavdelningar, City Gross</h1>
    <div>
      <a href="javascript:void(0)" id="expand-all">+ Utöka alla avsnitt</a>
      <a href="javascript:void(0)" id="collapse-all">- Minimera alla avsnitt</a>
    </div>
    <section id="sec-docs"><h2>Mina dokument</h2><p>CV uppladdat</p></section>
    <section id="sec-questions" style="display:none">
      <h2>Jobbspecifika frågor</h2>
      <div>
        <label for="ax-before">Har du tidigare arbetat i Axfoodkoncernen? *</label>
        <select id="ax-before">
          <option value="">Välj...</option>
          <option value="Ja">Ja</option>
          <option value="Nej">Nej</option>
        </select>
      </div>
      <div>
        <label for="ax-sales">Erfarenhet av sälj och service *</label>
        <select id="ax-sales">
          <option value="">Välj...</option>
          <option value="1-Ingen erfarenhet">1-Ingen erfarenhet</option>
          <option value="3-Längre än 1 år">3-Längre än 1 år</option>
        </select>
      </div>
    </section>
    <div class="sf-actions">
      <button type="button" id="save-draft">Spara</button>
      <button type="button" id="apply-final">Ansök</button>
    </div>
    <div id="sf-result"></div>
    <script>
      document.getElementById('expand-all').addEventListener('click', () => {
        document.getElementById('sec-questions').style.display = 'block';
      });
      document.getElementById('save-draft').addEventListener('click', () => {
        document.getElementById('sf-result').innerText = 'Utkast sparat (EJ skickad)';
      });
      document.getElementById('apply-final').addEventListener('click', () => {
        const b = document.getElementById('ax-before').value;
        const s = document.getElementById('ax-sales').value;
        document.getElementById('sf-result').innerText =
          (b === 'Nej' && s === '3-Längre än 1 år') ? 'Din ansökan har skickats!' : 'Saknar obligatoriska svar';
      });
    </script>
  </body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(sfAppHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      coverLetter: 'Hej!',
      autoSubmit: true,
      headless: true,
      facts: {},
      axfoodQuestionnaire: {
        workedInAxfoodBefore: 'Nej',
        salesAndServiceExperience: '3-Längre än 1 år'
      },
      customQA: []
    });
    assert.equal(res.confirmed, true, `Expected SuccessFactors expand + Ansök confirmation, got: ${res.error} | steps: ${(res.steps || []).join(' -> ')}`);
    assert.equal(res.submitted, true);
  } finally {
    server.close();
  }
});

test('AutoApplyEngine solves full SAP SuccessFactors Frågeformulär (94-country picklist, cascading type, custNatlID, span radios, topBar trap & span Ansök)', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  // Build 80+ countries with Sverige at index 79 (past the old 35-item cutoff!)
  const countries = Array.from({ length: 79 }, (_, i) => `Land_${String(i + 1).padStart(2, '0')}`);
  countries.push('Sverige', 'Tyskland', 'USA');
  const countryLis = ['Ingen markering', ...countries]
    .map((c) => `<li role="option">${c}</li>`)
    .join('');

  const fullSfHtml = `<!DOCTYPE html>
  <html lang="sv"><head><style>.dd { display:none; max-height:120px; overflow:auto; } .dd.open { display:block; }</style></head><body>
    <button type="submit" id="226:topBar" class="topBar rcmFormSectionTopBar">Frågeformulär</button>
    <form id="sf-full">
      <div class="RCMFormField">
        <label for="193:_input">* Har du tidigare arbetat i Axfoodkoncernen?</label>
        <div class="sfCascadingPicklist"><div class="paginatedPicklistContainer">
          <input type="text" id="193:_input" role="combobox" class="rcmpaginatedselectinput" aria-label="Har du tidigare arbetat i Axfoodkoncernen?" aria-controls="194:_listSelect" placeholder="Ingen markering" />
          <button type="button" id="193:_selectButton" class="rcmpaginatedselectbutton">v</button>
          <ul id="194:_listSelect" role="listbox" class="dd"><li role="option">Ingen markering</li><li role="option">Ja</li><li role="option">Nej</li></ul>
        </div></div>
      </div>

      <div class="RCMFormField">
        <label for="201:_input">* Arbetar du inom Axfoodkoncernen idag?</label>
        <div class="sfCascadingPicklist"><div class="paginatedPicklistContainer">
          <input type="text" id="201:_input" role="combobox" class="rcmpaginatedselectinput" aria-label="Arbetar du inom Axfoodkoncernen idag?" aria-controls="202:_listSelect" placeholder="Ingen markering" />
          <button type="button" id="201:_selectButton" class="rcmpaginatedselectbutton">v</button>
          <ul id="202:_listSelect" role="listbox" class="dd"><li role="option">Ingen markering</li><li role="option">Ja</li><li role="option">Nej</li></ul>
        </div></div>
      </div>

      <div class="RCMFormField">
        <label for="208:_input">* Personnummer från land</label>
        <div class="sfCascadingPicklist"><div class="paginatedPicklistContainer">
          <input type="text" id="208:_input" role="combobox" class="rcmpaginatedselectinput" aria-label="Personnummer från land" aria-controls="209:_listSelect" placeholder="Ingen markering" />
          <button type="button" id="208:_selectButton" class="rcmpaginatedselectbutton">v</button>
          <ul id="209:_listSelect" role="listbox" class="dd">${countryLis}</ul>
        </div></div>
      </div>

      <div class="RCMFormField">
        <label for="215:_input">* Typ av personnummer</label>
        <div class="sfCascadingPicklist"><div class="paginatedPicklistContainer">
          <input type="text" id="215:_input" role="combobox" class="rcmpaginatedselectinput" aria-label="Typ av personnummer" aria-controls="216:_listSelect" placeholder="Ingen markering" />
          <button type="button" id="215:_selectButton" class="rcmpaginatedselectbutton">v</button>
          <ul id="216:_listSelect" role="listbox" class="dd"><li role="option">Ingen markering</li><li role="option">Personnummer</li><li role="option">Samordningsnummer</li></ul>
        </div></div>
      </div>

      <div class="RCMFormField">
        <label for="221:_txtFld">* Ange personnummer (YYYYMMDD-NNNN)</label>
        <div><input type="text" id="221:_txtFld" name="custNatlID" /></div>
      </div>

      <div class="RCMFormField rcmFormQuestionElement">
        <label>* Fyller du minst 16 år i år, och har du gått ur nian?</label>
        <div class="fieldComponentInput"><div class="radioGroup" role="radiogroup">
          <div class="globalRadio"><span class="radioCheck radioOff">Ja<span role="radio" id="r1_ja" aria-checked="false"></span></span></div>
          <div class="globalRadio"><span class="radioCheck radioOff">Nej<span role="radio" id="r1_nej" aria-checked="false"></span></span></div>
        </div></div>
      </div>

      <div class="RCMFormField rcmFormQuestionElement">
        <label>* Har du möjlighet att arbeta dagtid?</label>
        <div class="fieldComponentInput"><div class="radioGroup" role="radiogroup">
          <div class="globalRadio"><span class="radioCheck radioOff">Ja<span role="radio" id="r2_ja" aria-checked="false"></span></span></div>
          <div class="globalRadio"><span class="radioCheck radioOff">Nej<span role="radio" id="r2_nej" aria-checked="false"></span></span></div>
        </div></div>
      </div>

      <span role="button" id="227:_saveBtn" class="rcmSaveButton">Spara</span>
      <span role="button" id="227:_submitBtn" class="rcmSaveButton">Ansök</span>
    </form>
    <div id="sf-out"></div>
    <script>
      const wirePicklist = (inpId, btnId, ulId) => {
        const inp = document.getElementById(inpId);
        const btn = document.getElementById(btnId);
        const ul = document.getElementById(ulId);
        const toggle = () => {
          document.querySelectorAll('.dd').forEach((x) => { if (x !== ul) x.classList.remove('open'); });
          ul.classList.toggle('open');
        };
        btn.addEventListener('click', toggle);
        inp.addEventListener('click', toggle);
        ul.querySelectorAll('[role="option"]').forEach((li) => {
          li.addEventListener('click', () => {
            inp.value = li.textContent.trim();
            ul.classList.remove('open');
          });
        });
      };
      wirePicklist('193:_input', '193:_selectButton', '194:_listSelect');
      wirePicklist('201:_input', '201:_selectButton', '202:_listSelect');
      wirePicklist('208:_input', '208:_selectButton', '209:_listSelect');
      wirePicklist('215:_input', '215:_selectButton', '216:_listSelect');

      document.querySelectorAll('.globalRadio').forEach((wrap) => {
        wrap.addEventListener('click', () => {
          const grp = wrap.closest('[role="radiogroup"]');
          grp.querySelectorAll('[role="radio"]').forEach((r) => {
            r.setAttribute('aria-checked', 'false');
            r.parentElement.classList.remove('radioOn');
          });
          const radio = wrap.querySelector('[role="radio"]');
          radio.setAttribute('aria-checked', 'true');
          radio.parentElement.classList.add('radioOn');
        });
      });

      document.getElementById('226:topBar').addEventListener('click', (e) => {
        e.preventDefault();
        document.getElementById('sf-out').innerText = 'WRONG: clicked topBar accordion!';
      });
      document.getElementById('227:_submitBtn').addEventListener('click', () => {
        const ok = document.getElementById('193:_input').value === 'Nej'
          && document.getElementById('201:_input').value === 'Nej'
          && document.getElementById('208:_input').value === 'Sverige'
          && document.getElementById('215:_input').value === 'Personnummer'
          && document.getElementById('221:_txtFld').value === '19990101-1234'
          && document.getElementById('r1_ja').getAttribute('aria-checked') === 'true'
          && document.getElementById('r2_ja').getAttribute('aria-checked') === 'true';
        if (!ok) {
          document.getElementById('sf-out').innerText = 'Saknar obligatoriska fält';
          return;
        }
        // Simulate SAP SuccessFactors async "Läser in..." loading alert before confirmation screen loads
        const loader = document.createElement('div');
        loader.setAttribute('role', 'alert');
        loader.id = 'sf-loading-alert';
        loader.innerText = 'Läser in...';
        document.body.appendChild(loader);
        setTimeout(() => {
          loader.remove();
          document.getElementById('sf-out').innerText = 'Din ansökan har skickats!';
        }, 3200);
      });
    </script>
  </body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fullSfHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      coverLetter: 'Hej!',
      autoSubmit: true,
      headless: true,
      facts: {},
      axfoodQuestionnaire: {
        workedInAxfoodBefore: 'Nej',
        workingInAxfoodNow: 'Nej',
        personalIdCountry: 'Sverige',
        personalIdType: 'Personnummer',
        personalNumber: '19990101-1234',
        daytime: 'Ja'
      },
      customQA: []
    });
    assert.equal(res.confirmed, true, `Expected full SuccessFactors submit confirmation, got: ${res.error} | steps: ${(res.steps || []).join(' -> ')}`);
    assert.equal(res.submitted, true);
  } finally {
    server.close();
  }
});

test('scoreBatchJobsWithAI and normalizeBatchJobScores always return IPC-safe score arrays', async () => {
  const emptyRes = await scoreBatchJobsWithAI([], { apiKey: '' });
  assert.ok(Array.isArray(emptyRes.scores), 'Empty batch must return an Array (never a Map)');
  assert.deepEqual(emptyRes.scores, []);

  const noKeyRes = await scoreBatchJobsWithAI([{ id: '101', headline: 'Butikssäljare' }], { apiKey: '' });
  assert.ok(Array.isArray(noKeyRes.scores), 'Missing-key result must return an Array (never a Map)');
  assert.ok(noKeyRes.error.includes('API-nyckel'));

  const normalized = normalizeBatchJobScores([
    { id: 101, score: 112.6, reason: '  Mycket bra matchning  ' },
    { id: '101', score: 10, reason: 'Dubblett som ska ignoreras' },
    { id: '202', score: -5, reason: 'Kräver B-körkort' },
    { id: '303', score: 74.4, reason: 'Rimlig matchning' },
    null,
    { score: 50 }
  ]);
  assert.deepEqual(normalized, [
    { id: '101', score: 100, reason: 'Mycket bra matchning' },
    { id: '202', score: 0, reason: 'Kräver B-körkort' },
    { id: '303', score: 74, reason: 'Rimlig matchning' }
  ]);

  const wrapped = normalizeBatchJobScores({ scores: [{ id: '404', score: 88, reason: 'Passar CV' }] });
  assert.deepEqual(wrapped, [{ id: '404', score: 88, reason: 'Passar CV' }]);
});

test('v4.7 styled cover letter PDF, fallback PDF text extraction, custom filter keywords & ATS platform detector work accurately', () => {
  const styledPdf = createFormattedPdfBuffer('Hej!\n\nJag söker tjänsten i Östergötland med fokus på service och kassa.', {
    header: {
      applicantName: 'Anna Lindqvist',
      contactLine: 'Linköping  •  070-123 45 67  •  anna@example.com',
      date: '20 december 2026',
      subject: 'Ansökan: Butikssäljare — Exempelbutiken AB'
    }
  });
  const pdfLatin = styledPdf.toString('latin1');
  assert.ok(pdfLatin.startsWith('%PDF-1.4'), 'Styled PDF must start with valid PDF header');
  assert.ok(pdfLatin.includes('Anna Lindqvist'), 'Styled PDF must include applicant name in header');
  assert.ok(pdfLatin.includes('re f'), 'Styled PDF must draw top accent bar');

  const extracted = extractTextFromPdfBufferFallback(styledPdf);
  assert.ok(extracted.includes('Anna Lindqvist'), 'Fallback PDF text extractor should recover header name');
  assert.ok(extracted.includes('service och kassa'), 'Fallback PDF text extractor should recover body text');

  // Custom exclude / include keywords
  const salesJob = {
    headline: 'Säljare till kundcenter',
    description: { text: '100% provision och telefonförsäljning på fältet.' },
    driving_license_required: false
  };
  assert.equal(isJobRealisticForProfile(salesJob, {}, { customExcludeKeywords: ['provision', 'telefonförsäljare'] }), false);
  const coordJob = {
    headline: 'Projektledare Event',
    description: { text: 'Koordinera event för studenter.' },
    driving_license_required: false
  };
  assert.equal(isJobRealisticForProfile(coordJob, {}, {}), false, 'Blocked by default title pattern');
  assert.equal(
    isJobRealisticForProfile(coordJob, {}, { customIncludeKeywords: ['projektledare'] }),
    true,
    'Custom include keyword should allow matching title'
  );

  // ATS platform detection
  assert.equal(detectAtsPlatform({ application_details: { url: 'https://jobb.axfood.se/job/123' } }).id, 'successfactors');
  assert.equal(detectAtsPlatform({ application_details: { url: 'https://karriar.firstcamp.se/jobs/123', email: '' }, _applyMeta: { type: 'web', url: 'https://firstcamp.teamtailor.com/jobs/1' } }).id, 'teamtailor');
  assert.equal(detectAtsPlatform({ application_details: { url: 'https://sv.varbi.com/apply/123' } }).compat, 'handover');
  assert.equal(detectAtsPlatform({ application_details: { email: 'hr@example.com' }, _applyMeta: { type: 'email', email: 'hr@example.com' } }).id, 'email');

  // Pending assessment detector
  assert.equal(detectPendingAssessment('Tack för din ansökan! Det finns väntande utvärderingar för denna kandidat. Genomför test'), true);
  assert.equal(detectPendingAssessment('Tack för din ansökan! Vi återkommer inom kort.'), false);
});

test('v4.7 application pipeline stages, Aktivitetsrapport CSV, multi-CV profiles & safe backup work cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'platssok-v47-'));
  try {
    const store = new DesktopStorage(tmpDir);
    store.saveProfile({
      name: 'Anna Lindqvist',
      email: 'anna@example.com',
      apiKey: 'AIzaSyA12345678901234567890',
      axfoodPassword: 'demo-password',
      personalNumber: '19990101-1234',
      cvSummary: 'Service och kassa i butik.',
      letter: 'Hej! Standardbrev.'
    });

    // Pending test auto-sets stage -> test_pending and preserves user notes on update
    const rec = store.upsertAppliedJob({
      jobId: 'job-1',
      headline: 'Butikssäljare',
      employer: 'Exempelbutiken AB',
      municipality: 'Linköping',
      url: 'https://example.com/job/1',
      appliedAt: '2026-12-20T08:00:00.000Z',
      status: 'confirmed',
      statusLabel: 'Bekräftad — Test väntar',
      pendingTest: true
    });
    assert.equal(rec.stage, 'test_pending');

    store.updateAppliedJobMeta('job-1', { stage: 'interview', notes: 'Intervju tisdag kl 14:00' });
    const loaded = store.loadAppliedJobs();
    assert.equal(loaded[0].stage, 'interview');
    assert.equal(loaded[0].notes, 'Intervju tisdag kl 14:00');
    assert.equal(loaded[0].pendingTest, false);

    // CSV Aktivitetsrapport
    const csv = buildActivityReportCsv(loaded, { month: '2026-12' });
    assert.ok(csv.startsWith('\uFEFFDatum;Arbetsgivare;'), 'CSV must start with UTF-8 BOM and Swedish semicolon header');
    assert.ok(csv.includes('Exempelbutiken AB;Butikssäljare;Linköping;'));
    assert.ok(csv.includes(';Intervju;Intervju tisdag kl 14:00;'));
    const emptyMonthCsv = buildActivityReportCsv(loaded, { month: '2025-01' });
    assert.equal(emptyMonthCsv.trim().split('\n').length, 1, 'Non-matching month should contain only CSV header');

    // Multi-CV profile auto-matching by keywords
    const created = store.saveCvProfile({
      name: 'Lager & Logistik',
      keywords: 'lager, plock, pack, terminal',
      cvSummary: 'Erfarenhet av lager och plock.',
      letter: 'Hej! Jag söker lagerjobb.'
    });
    const fakePdfPath = path.join(tmpDir, 'lager-cv.pdf');
    fs.writeFileSync(fakePdfPath, createFormattedPdfBuffer('Lager CV'));
    store.uploadCvPdfForProfile(created.savedId, fakePdfPath, 'Lager_CV.pdf');

    const profile = store.loadProfile();
    const matchedWarehouse = store.resolveCvProfileForJob(profile, { headline: 'Lagerarbetare plock och pack' });
    assert.equal(matchedWarehouse.name, 'Lager & Logistik');
    assert.equal(matchedWarehouse.cvFileName, 'Lager_CV.pdf');
    assert.equal(matchedWarehouse.matchMode, 'auto');

    const matchedRetail = store.resolveCvProfileForJob(profile, { headline: 'Butikssäljare kassa' });
    assert.equal(matchedRetail.id, 'default');

    // Safe backup omits secrets by default, includes uploaded CV PDF, and preserves local secrets on import
    const customMainPdf = path.join(tmpDir, 'main-cv.pdf');
    fs.writeFileSync(customMainPdf, createFormattedPdfBuffer('Mitt eget CV'));
    store.saveUploadedCvPdf(customMainPdf, 'Mitt_CV.pdf');

    const safeBackup = store.exportBackup({ includeSecrets: false, includeCvPdf: true });
    assert.equal(safeBackup.profile.apiKey, '', 'Safe backup must omit apiKey');
    assert.equal(safeBackup.profile.axfoodPassword, '', 'Safe backup must omit axfoodPassword');
    assert.equal(safeBackup.profile.personalNumber, '', 'Safe backup must omit personalNumber');
    assert.equal(safeBackup.uploadedCv?.name, 'Mitt_CV.pdf', 'Backup should embed uploaded CV PDF');

    const restored = store.importBackup(safeBackup);
    assert.equal(restored.profile.apiKey, 'AIzaSyA12345678901234567890', 'Importing secret-free backup must keep existing local secrets');
    assert.equal(store.ensureCvPdf(restored.profile).name, 'Mitt_CV.pdf');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v4.8 AI-träning 2.0: ATS Readiness Pack, history harvest, conflict/duplicate detector & dismissed persistence', () => {
  const profile = {
    age: '23',
    license: 'Inget körkort',
    startDate: 'Omgående',
    shiftWeekend: 'Ja',
    shiftEvening: 'Ja',
    shiftEarlyMorning: 'Ja',
    salesServiceExp: '3-Längre än 1 år',
    customQA: [
      { q: 'Kan du visa utdrag ur belastningsregistret?', a: 'Ja' },
      { q: 'Kan du arbeta helger?', a: 'Ja' },
      { q: 'Vill du jobba helg?', a: 'Nej' },
      { q: 'Kan du visa utdrag ur belastningsregistret', a: 'Ja' }
    ]
  };

  const readiness = computeAtsReadiness(profile);
  assert.equal(readiness.totalCount, 28);
  assert.ok(readiness.coveredCount >= 9, `Expected >=9 covered items from profile + QA, got ${readiness.coveredCount}`);
  const over20 = readiness.items.find((i) => i.id === 'core_over20');
  assert.equal(over20.covered, true);
  assert.equal(over20.currentAnswer, 'Ja');
  const ownCar = readiness.items.find((i) => i.id === 'core_own_car');
  assert.equal(ownCar.covered, true);
  assert.equal(ownCar.currentAnswer, 'Nej');

  const audit = detectCustomQAConflicts(profile.customQA);
  assert.ok(audit.conflicts.some((c) => c.topic === 'Helgarbete'), 'Should detect Ja vs Nej weekend conflict');
  assert.ok(audit.duplicates.length >= 1, 'Should detect duplicate criminal-record question');

  const history = [
    {
      employer: 'Butik A',
      unansweredQuestions: [
        { question: 'Kan du visa utdrag ur belastningsregistret?', options: ['Ja', 'Nej'] },
        { question: 'Har du utbildning inom livsmedelshygien?', options: ['Ja', 'Nej'] },
        { question: 'Kan du bo i Visby i sommar?', options: ['Ja', 'Nej'] }
      ]
    },
    {
      employer: 'Butik B',
      unansweredQuestions: [
        { question: 'Har du utbildning inom livsmedelshygien?', options: ['Ja', 'Nej'] }
      ]
    }
  ];
  const harvested = harvestUnansweredFromHistory(history, profile, ['Kan du bo i Visby i sommar?']);
  assert.equal(harvested.length, 1, 'Should skip answered and dismissed questions and deduplicate');
  assert.equal(harvested[0].question, 'Har du utbildning inom livsmedelshygien?');
  assert.equal(harvested[0].count, 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'platssok-v48-'));
  try {
    const store = new DesktopStorage(tmpDir);
    store.dismissTrainingQuestion('Kan du bo i Visby i sommar?');
    assert.equal(store.loadSettings().dismissedTrainingQuestions.length, 1);
    store.resetTrainingHistory();
    assert.equal(store.loadSettings().dismissedTrainingQuestions.length, 0);
    assert.equal(store.loadSettings().trainingNextOffset, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v4.8 read-only live ATS form crawler extracts screening questions & options without submitting', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  let formSubmitted = false;
  const formHtml = `<!DOCTYPE html>
  <html lang="sv"><body>
    <form id="ats-form" action="/submit" method="POST">
      <label for="fn">Förnamn *</label>
      <input type="text" id="fn" name="first_name" required />
      <label for="em">E-post *</label>
      <input type="email" id="em" name="email" required />

      <fieldset>
        <legend>Har du tidigare kassavana? *</legend>
        <label><input type="radio" name="q_pos" value="ja" required /> Ja</label>
        <label><input type="radio" name="q_pos" value="nej" /> Nej</label>
      </fieldset>

      <div class="field">
        <label for="q_shift">Vilket skift föredrar du? *</label>
        <select id="q_shift" name="q_shift" required>
          <option value="">Välj...</option>
          <option value="dag">Dagtid</option>
          <option value="kvall">Kväll &amp; helg</option>
          <option value="flex">Flexibel</option>
        </select>
      </div>

      <button type="submit">Skicka ansökan</button>
    </form>
  </body></html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/submit') {
      formSubmitted = true;
      res.writeHead(200);
      res.end('SUBMITTED');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(formHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.crawlFormQuestions(
      [
        {
          id: 'crawl-1',
          headline: 'Butikssäljare',
          employer: { name: 'Exempelbutiken AB' },
          application_details: { url: `http://127.0.0.1:${port}/apply` }
        }
      ],
      { maxForms: 3 }
    );
    assert.equal(res.ok, true, `Crawler error: ${res.error}`);
    assert.equal(res.crawledCount, 1);
    assert.equal(res.formsFound, 1);
    assert.equal(formSubmitted, false, 'Read-only crawler must NEVER submit a form');
    const qTexts = res.questions.map((q) => q.question);
    assert.ok(qTexts.some((q) => /kassavana/i.test(q)), `Expected kassavana question, got: ${JSON.stringify(qTexts)}`);
    assert.ok(qTexts.some((q) => /skift/i.test(q)), `Expected skift question, got: ${JSON.stringify(qTexts)}`);
    assert.ok(!qTexts.some((q) => /^förnamn$/i.test(q)), 'Must skip standard Förnamn contact input');
    const shiftQ = res.questions.find((q) => /skift/i.test(q.question));
    assert.ok(shiftQ.options.includes('Dagtid') && shiftQ.options.includes('Flexibel'), 'Should capture real select options');
  } finally {
    server.close();
  }
});

test('Multi-CV word-boundary matching & junior tech CV-filter allow IT-security roles without false retail matches', () => {
  // Word-boundary safety: short acronym "it" must match IT roles, never "servitör", "meriterande", "butik", "kvalitet"
  assert.equal(keywordMatchesText('it', 'IT-supporttekniker / Servicedesk'), true);
  assert.equal(keywordMatchesText('it', 'Data/IT'), true);
  assert.equal(keywordMatchesText('it', 'Servitör med hög kvalitet och meriterande butiksvana'), false);
  assert.equal(keywordMatchesText('soc', 'Junior SOC Analyst'), true);
  assert.equal(keywordMatchesText('soc', 'Socialsekreterare'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'platssok-multicv-'));
  try {
    const store = new DesktopStorage(tmpDir);
    store.saveProfile({
      name: 'Anna Lindqvist',
      email: 'anna@example.com',
      license: 'Inget körkort',
      cvSummary: 'Service och kassa i butik.',
      letter: 'Hej! Servicebrev.'
    });
    const saved = store.saveCvProfile({
      id: 'tech_sec',
      name: 'IT-Säkerhet & Tech',
      keywords: ['it-säkerhet', 'soc', 'blue team', 'it-support', 'servicedesk', 'supporttekniker', 'data/it', 'it'],
      cvSummary: 'Junior IT-säkerhet med BTL1, Splunk, Wireshark, Linux.',
      letter: 'Hej! IT-brev.'
    });
    const fakeTechPdf = path.join(tmpDir, 'tech-cv.pdf');
    fs.writeFileSync(fakeTechPdf, createFormattedPdfBuffer('Tech CV'));
    store.uploadCvPdfForProfile(saved.savedId, fakeTechPdf, 'Tech_CV.pdf');

    const profile = store.loadProfile();

    const socJob = { headline: 'Junior SOC Analyst', occupation_field: { label: 'Data/IT' }, description: { text: 'SIEM och logganalys.' } };
    const supportJob = { headline: 'IT-supporttekniker', occupation_field: { label: 'Data/IT' }, description: { text: 'Servicedesk och Windows.' } };
    const seniorSecJob = { headline: 'Senior Security Architect / CISO', occupation_field: { label: 'Data/IT' }, description: { text: '10 års erfarenhet.' } };
    const waiterJob = { headline: 'Servitör till hotell', occupation_field: { label: 'Hotell, restaurang' }, description: { text: 'Meriterande med kvalitet och service.' } };

    assert.equal(store.resolveCvProfileForJob(profile, socJob).cvFileName, 'Tech_CV.pdf');
    assert.equal(store.resolveCvProfileForJob(profile, supportJob).cvFileName, 'Tech_CV.pdf');
    assert.equal(store.resolveCvProfileForJob(profile, waiterJob).id, 'default', 'Waiter ad must stay on Standard-CV');

    assert.equal(isJobRealisticForProfile(socJob, profile, {}), true, 'Junior SOC role must pass CV realism filter');
    assert.equal(isJobRealisticForProfile(supportJob, profile, {}), true, 'IT-supporttekniker must pass when tech CV profile exists');
    assert.equal(isJobRealisticForProfile(seniorSecJob, profile, {}), false, 'Senior Security Architect / CISO must remain blocked');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v4.9 external job URL parser (JSON-LD & HTML), job highlights, recruiter contacts & saved shortlist work cleanly', async () => {
  const ldHtml = `<!DOCTYPE html><html><head>
    <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "JobPosting",
        "title": "Junior SOC Analyst",
        "hiringOrganization": { "name": "Nordic Cyber AB" },
        "jobLocation": { "address": { "addressLocality": "Linköping" } },
        "jobLocationType": "TELECOMMUTE",
        "validThrough": "2026-12-31",
        "description": "<p>We are looking for a Junior SOC Analyst. Urval sker löpande. Säkerhetsprövning krävs för tjänsten.</p>"
      }
    </script>
  </head><body><h1>Junior SOC Analyst</h1></body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(ldHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const fetched = await fetchExternalJobFromUrl(`http://127.0.0.1:${port}/jobs/soc`);
    assert.equal(fetched.ok, true, `Expected clean fetch, got error: ${fetched.error}`);
    assert.equal(fetched.job.headline, 'Junior SOC Analyst');
    assert.equal(fetched.job.employer.name, 'Nordic Cyber AB');
    assert.equal(fetched.job.workplace_address.municipality, 'Linköping');
    assert.equal(fetched.job.remote_work, true);
    assert.equal(fetched.job._isExternal, true);

    const flags = extractJobHighlights(fetched.job).map((f) => f.id);
    assert.ok(flags.includes('rolling'), 'Should detect Urval sker löpande');
    assert.ok(flags.includes('clearance'), 'Should detect Säkerhetsprövning');
    assert.ok(flags.includes('remote'), 'Should detect remote/hybrid');

    const fallbackParsed = parseExternalJobHtml(
      '<html><head><title>IT-Support</title><meta property="og:site_name" content="Example Tech"></head><body><main><p>Helpdesk med Windows och Linux i högt tempo. Skiftarbete förekommer.</p></main></body></html>',
      'https://jobs.example.com/it-support'
    );
    assert.equal(fallbackParsed.headline, 'IT-Support');
    assert.equal(fallbackParsed.employer.name, 'Example Tech');

    const contacts = extractRecruiterContacts({
      application_contacts: [
        { name: 'Sara Ek', description: 'Rekryterare', email: 'sara@example.com', telephone: '070-123 45 67' },
        { name: 'Sara Ek', description: 'Rekryterare', email: 'sara@example.com', telephone: '070-123 45 67' }
      ],
      application_details: { email: 'jobs@example.com' }
    });
    assert.equal(contacts.length, 2, 'Should deduplicate contacts and append fallback email');
    assert.equal(contacts[0].name, 'Sara Ek');

    // Bookmarks & CV-profile edit preserving PDF path
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'platssok-v49-'));
    try {
      const store = new DesktopStorage(tmpDir);
      store.saveBookmarkJob(fetched.job);
      assert.equal(store.loadSettings().savedJobs.length, 1);
      store.removeBookmarkJob(fetched.job.id);
      assert.equal(store.loadSettings().savedJobs.length, 0);

      const created = store.saveCvProfile({
        id: 'sec1',
        name: 'IT-Säkerhet',
        keywords: 'soc, splunk',
        cvSummary: 'Original text',
        letter: 'Original letter'
      });
      const pdfFile = path.join(tmpDir, 'sec.pdf');
      fs.writeFileSync(pdfFile, createFormattedPdfBuffer('Sec CV'));
      store.uploadCvPdfForProfile(created.savedId, pdfFile, 'Sec_CV.pdf');

      // Edit keywords/text and ensure uploaded PDF metadata is preserved
      const edited = store.saveCvProfile({
        id: 'sec1',
        name: 'IT-Säkerhet & Tech',
        keywords: 'soc, splunk, wireshark',
        cvSummary: 'Updated text',
        letter: 'Updated letter'
      });
      const secProf = edited.cvProfiles.find((p) => p.id === 'sec1');
      assert.equal(secProf.name, 'IT-Säkerhet & Tech');
      assert.equal(secProf.cvFileName, 'Sec_CV.pdf');
      assert.equal(secProf.cvSummary, 'Updated text');

      // Recruiter contacts persist on applied jobs
      const applied = store.upsertAppliedJob({
        jobId: 'job-c1',
        headline: 'SOC Analyst',
        employer: 'Nordic Cyber AB',
        status: 'confirmed',
        contacts
      });
      assert.equal(applied.contacts.length, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    server.close();
  }
});

test('AutoApplyEngine dismisses Funding Choices "Jag samtycker" modal and clicks "Sök det här jobbet" entry button', async (t) => {
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  const landingHtml = `<!DOCTYPE html><html lang="sv"><head><style>
    .fc-consent-root { position: fixed; inset: 0; background: rgba(0,0,0,0.5); z-index: 9999; display: flex; align-items: center; justify-content: center; }
    .fc-dialog { background: #fff; padding: 24px; }
  </style></head><body>
    <div class="fc-consent-root" id="cmp-overlay">
      <div class="fc-dialog">
        <p>Vi behöver samtycke för att hantera personuppgifter.</p>
        <button type="submit" id="cmp-manage">Hantera alternativ</button>
        <button type="submit" id="cmp-accept">Jag samtycker</button>
      </div>
    </div>
    <main>
      <h1>Extrajobb på lager i Linköping</h1>
      <a href="/apply" id="apply-entry">Sök det här jobbet</a>
    </main>
    <script>
      document.getElementById('cmp-accept').addEventListener('click', () => {
        document.getElementById('cmp-overlay').remove();
      });
    </script>
  </body></html>`;

  const applyHtml = `<!DOCTYPE html><html lang="sv"><body>
    <form id="app-form">
      <input type="text" name="first_name" placeholder="Förnamn" required />
      <input type="text" name="last_name" placeholder="Efternamn" required />
      <input type="email" name="email" placeholder="E-post" required />
      <input type="file" name="cv" />
      <textarea name="cover_letter" placeholder="Personligt brev"></textarea>
      <button type="submit">Skicka ansökan</button>
    </form>
    <div id="done"></div>
    <script>
      document.getElementById('app-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        if (fd.get('first_name') === 'Anna' && fd.get('email') === 'anna@example.com') {
          document.getElementById('done').innerText = 'Tack för din ansökan!';
        }
      });
    </script>
  </body></html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(req.url === '/apply' ? applyHtml : landingHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      phone: '070-123 45 67',
      coverLetter: 'Hej! Jag söker tjänsten i Linköping.',
      cvPdfBase64: createFormattedPdfBuffer('CV Anna Lindqvist').toString('base64'),
      autoSubmit: true,
      headless: true,
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort' },
      customQA: []
    });
    assert.equal(res.confirmed, true, `Expected confirmed submit after dismissing CMP & clicking Sök det här jobbet, got: ${res.error} | steps: ${(res.steps || []).join(' -> ')}`);
    assert.equal(res.submitted, true);
  } finally {
    server.close();
  }
});

test('AutoApplyEngine handles Hailey HR "Vänligen välj ett alternativ" selects, image/* avatar inputs, and phone-format validation retry', async (t) => {
  assert.equal(normalizePhoneForRetry('070-123 45 67'), '+46701234567');
  assert.equal(normalizePhoneForRetry('+46701234567'), '0701234567');

  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  const haileyHtml = `<!DOCTYPE html><html lang="sv"><body>
    <form id="hailey-form" novalidate>
      <section>
        <h3>Kontaktuppgifter</h3>
        <div class="field"><label for="fn">Förnamn *</label><input id="fn" name="first_name" type="text" /></div>
        <div class="field"><label for="ln">Efternamn *</label><input id="ln" name="last_name" type="text" /></div>
        <div class="field"><label for="em">Email *</label><input id="em" name="email" type="email" /></div>
        <div class="field">
          <label for="ph">Telefon *</label>
          <input id="ph" name="phone" type="tel" placeholder="Ange telefon här" />
          <div class="field-error" id="err-ph" style="display:none">Detta fält kräver ett giltigt telefonnummer</div>
        </div>
        <div class="field"><label for="avatar">Profilbild</label><input id="avatar" type="file" accept="image/*" /></div>
      </section>
      <section>
        <h3>Ansökan</h3>
        <div class="field">
          <label for="exp_sel">Hur många års erfarenhet har du inom lager och logistik? *</label>
          <select id="exp_sel" name="exp_years">
            <option value="-1">Vänligen välj ett alternativ</option>
            <option value="0">Ingen erfarenhet</option>
            <option value="1">1-2 år</option>
          </select>
          <div class="field-error" id="err-exp" style="display:none">Detta fält måste anges</div>
        </div>
        <div class="field">
          <label>Ladda upp CV *</label>
          <div><input id="cv_file" type="file" accept=".pdf,application/pdf" /></div>
          <div class="field-error" id="err-cv" style="display:none">En fil måste laddas upp</div>
        </div>
        <div class="field">
          <label for="cov">Personligt brev</label>
          <textarea id="cov" name="cover_letter"></textarea>
        </div>
      </section>
      <button type="submit">Skicka in ansökan</button>
    </form>
    <div id="out"></div>
    <script>
      document.getElementById('hailey-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fn = document.getElementById('fn').value.trim();
        const ln = document.getElementById('ln').value.trim();
        const em = document.getElementById('em').value.trim();
        const ph = document.getElementById('ph').value.trim();
        const exp = document.getElementById('exp_sel').value;
        const cvFiles = document.getElementById('cv_file').files;

        const phoneValid = /^\\+467\\d{8}$/.test(ph);
        const expValid = exp === '0' || exp === '1';
        const cvValid = Boolean(cvFiles && cvFiles.length > 0 && /\\.pdf$/i.test(cvFiles[0].name));

        document.getElementById('err-ph').style.display = phoneValid ? 'none' : 'block';
        document.getElementById('err-exp').style.display = expValid ? 'none' : 'block';
        document.getElementById('err-cv').style.display = cvValid ? 'none' : 'block';

        if (fn && ln && em && phoneValid && expValid && cvValid) {
          document.getElementById('out').innerText = 'Tack för din ansökan!';
        } else {
          // Simulate SPA re-render clearing uncontrolled DOM text inputs on failed submit
          document.getElementById('fn').value = '';
          document.getElementById('ln').value = '';
          document.getElementById('em').value = '';
          document.getElementById('ph').value = '';
          document.getElementById('cov').value = '';
        }
      });
    </script>
  </body></html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(haileyHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      phone: '070-123 45 67',
      coverLetter: 'Hej! Jag söker tjänsten som lagerarbetare.',
      cvPdfBase64: createFormattedPdfBuffer('CV Anna Lindqvist').toString('base64'),
      autoSubmit: true,
      headless: true,
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort' },
      customQA: [],
      solveQuestionsWithAI: async (questions) => {
        const answers = new Map();
        for (const q of questions) {
          if (q.question.includes('lager')) {
            answers.set(q.id, { id: q.id, status: 'answered', selectedOptionIndices: [1], textValue: '' });
          }
        }
        return { answers, model: 'mock-gemini', error: '' };
      }
    });
    assert.equal(res.confirmed, true, `Expected confirmed submit on Hailey HR form, got: ${res.error} | steps: ${(res.steps || []).join(' -> ')}`);
    assert.equal(res.submitted, true);
  } finally {
    server.close();
  }
});

test('Boolean Q&A matching never mistakes Swedish "jag" for "Ja" and enforces Profile license/forklift settings', async (t) => {
  // 1. Exact regression: "Nej, jag har inte körkort..." contains "jag" (which contains substring "ja")
  const drivingQA = [
    {
      q: 'Har du körkort för personbil (B-körkort)?',
      a: 'Nej, jag har inte körkort utan förlitar mig på kollektivtrafik och att cykla/gå.'
    },
    {
      q: 'Har du truckkort (t.ex. A1-A4, B1-B4)?',
      a: 'Nej, jag har inget truckkort i nuläget.'
    },
    {
      q: 'Har du erfarenhet av arbete inom e-handel eller orderhantering?',
      a: 'Nej, men jag är snabb att lära mig nya system och processer.'
    },
    {
      q: 'Har du några biverkningar eller hälsotillstånd som kan påverka ditt arbete?',
      a: 'Nej, jag har god hälsa och fysik som klarar av ett rörligt arbete.'
    },
    {
      q: 'Har du fyllt 18 år?',
      a: 'Ja, jag är 23 år gammal.'
    }
  ];

  assert.deepEqual(
    matchCustomQAForOptions('Har du körkort? *', ['Ja', 'Nej'], drivingQA),
    { matched: true, indices: [1], textValue: '' }
  );
  assert.deepEqual(
    matchCustomQAForOptions('Har du truckkort? *', ['Ja', 'Nej'], drivingQA),
    { matched: true, indices: [1], textValue: '' }
  );
  assert.deepEqual(
    matchCustomQAForOptions('Har du erfarenhet av arbete inom e-handel?', ['Ja', 'Nej'], drivingQA),
    { matched: true, indices: [1], textValue: '' }
  );
  assert.deepEqual(
    matchCustomQAForOptions('Har du fyllt 18 år?', ['Ja', 'Nej'], drivingQA),
    { matched: true, indices: [0], textValue: '' }
  );

  // 2. parseBooleanAnswer must never treat "Jag ..." or "Januari" as "ja"
  assert.equal(parseBooleanAnswer('Nej, jag har inte körkort'), 'nej');
  assert.equal(parseBooleanAnswer('Jag har inget körkort'), 'nej');
  assert.equal(parseBooleanAnswer('Jag saknar erfarenhet'), 'nej');
  assert.equal(parseBooleanAnswer('Inget körkort'), 'nej');
  assert.equal(parseBooleanAnswer('Januari 2027'), null);
  assert.equal(parseBooleanAnswer('Jag är öppen för heltid och deltid'), null);
  assert.equal(parseBooleanAnswer('Ja, absolut'), 'ja');

  // 3. findOptionIndexForAnswer must not match "Ja" inside "jag" or positive classes inside negated text
  assert.equal(findOptionIndexForAnswer('Nej, jag har inte körkort', ['Ja', 'Nej']), 1);
  assert.equal(findOptionIndexForAnswer('Jag har inget körkort', ['Ja', 'Nej']), 1);
  assert.equal(findOptionIndexForAnswer('Nej, jag har inte B-körkort', ['B-körkort', 'C-körkort', 'Inget körkort']), 2);
  assert.equal(findOptionIndexForAnswer('Nej, jag har inte B-körkort', ['B-körkort', 'C-körkort']), -1);
  assert.equal(findOptionIndexForAnswer('Sverige', ['Norge', 'Sverige', 'Danmark']), 1);

  // 4. Structured Profile Settings (Inget körkort / empty / B-körkort vs C-körkort)
  assert.deepEqual(
    decideBooleanAnswer('Har du körkort? *', {
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort' },
      customQA: [{ q: 'Har du körkort?', a: 'Ja' }] // stale contradictory Q&A must NOT override Inget körkort setting
    }),
    { answer: 'nej', matched: true }
  );
  assert.deepEqual(
    decideBooleanAnswer('Har du körkort?', { facts: { license: '' }, customQA: [] }),
    { answer: 'nej', matched: true }
  );
  assert.deepEqual(
    decideBooleanAnswer('Har du C-körkort?', { facts: { license: 'B-körkort' }, customQA: [] }),
    { answer: 'nej', matched: true }
  );
  assert.deepEqual(
    decideBooleanAnswer('Har du B-körkort?', { facts: { license: 'B-körkort' }, customQA: [] }),
    { answer: 'ja', matched: true }
  );
  assert.equal(matchSelectAnswer('Har du körkort?', { facts: { license: '' } }), 'Nej');
  assert.equal(matchSelectAnswer('Har du truckkort?', { facts: { forklift: '' } }), 'Nej');

  // 5. End-to-end Playwright check on HaileyHR-style segmented Ja/Nej toggle radios
  if (!detectBrowserEngine().available) {
    t.skip('No local Chromium/Edge/Chrome available in this environment');
    return;
  }

  let submittedValues = null;
  const formHtml = `<!DOCTYPE html><html lang="sv"><body>
    <form id="f">
      <input name="first_name" type="text" />
      <input name="last_name" type="text" />
      <input name="email" type="email" />
      <fieldset>
        <legend>Talar du flytande svenska i tal och skrift? *</legend>
        <label for="q0-0"><input type="radio" id="q0-0" name="swedish" value="true" style="opacity:0" /><span>Ja</span></label>
        <label for="q0-1"><input type="radio" id="q0-1" name="swedish" value="false" style="opacity:0" /><span>Nej</span></label>
      </fieldset>
      <fieldset>
        <legend>Har du körkort? *</legend>
        <label for="q1-0"><input type="radio" id="q1-0" name="license" value="true" style="opacity:0" /><span>Ja</span></label>
        <label for="q1-1"><input type="radio" id="q1-1" name="license" value="false" style="opacity:0" /><span>Nej</span></label>
      </fieldset>
      <fieldset>
        <legend>Har du truckkort? *</legend>
        <label for="q2-0"><input type="radio" id="q2-0" name="forklift" value="true" style="opacity:0" /><span>Ja</span></label>
        <label for="q2-1"><input type="radio" id="q2-1" name="forklift" value="false" style="opacity:0" /><span>Nej</span></label>
      </fieldset>
      <button type="submit">Skicka in ansökan</button>
    </form>
    <div id="done"></div>
    <script>
      document.getElementById('f').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = JSON.stringify({
          swedish: fd.get('swedish'),
          license: fd.get('license'),
          forklift: fd.get('forklift')
        });
        await fetch('/submit', { method: 'POST', body });
        document.getElementById('done').innerText = 'Tack för din ansökan!';
      });
    </script>
  </body></html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/submit' && req.method === 'POST') {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        submittedValues = JSON.parse(data);
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(formHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const engine = new AutoApplyEngine(null);

  try {
    const res = await engine.run({
      url: `http://127.0.0.1:${port}/`,
      firstName: 'Anna',
      lastName: 'Lindqvist',
      fullName: 'Anna Lindqvist',
      applicantEmail: 'anna@example.com',
      phone: '070-123 45 67',
      coverLetter: 'Hej! Jag söker tjänsten.',
      cvPdfBase64: createFormattedPdfBuffer('CV Anna Lindqvist').toString('base64'),
      autoSubmit: true,
      headless: true,
      facts: { license: 'Inget körkort', forklift: 'Inget truckkort' },
      customQA: drivingQA
    });
    assert.equal(res.confirmed, true, `Expected confirmed submit, got: ${res.error}`);
    assert.deepEqual(submittedValues, { swedish: 'true', license: 'false', forklift: 'false' });
  } finally {
    server.close();
  }
});
