import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import http from 'node:http';
import { createFormattedPdfBuffer, wrapTextToLines } from '../src/main/pdf-generator.js';
import { isJobRealisticForProfile } from '../src/main/cv-filter.js';
import { buildJobSearchParams, deduplicateJobs, classifyApplicationMethod } from '../src/main/jobtech-service.js';
import { parseGeminiJson, normalizeAiFormAnswers } from '../src/main/gemini-service.js';
import {
  AutoApplyEngine,
  decideBooleanAnswer,
  matchSelectAnswer,
  matchCustomQAForOptions,
  makeShortName,
  detectBrowserEngine
} from '../src/main/auto-apply-bot.js';
import { DesktopStorage } from '../src/main/storage.js';
import { compareSemver } from '../src/main/semver.js';
import {
  IssueReporter,
  sanitizeText,
  shouldAutoReportFailure
} from '../src/main/issue-reporter.js';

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
