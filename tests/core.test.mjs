import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createFormattedPdfBuffer, wrapTextToLines } from '../src/main/pdf-generator.js';
import { isJobRealisticForProfile } from '../src/main/cv-filter.js';
import { buildJobSearchParams, deduplicateJobs, classifyApplicationMethod } from '../src/main/jobtech-service.js';
import { parseGeminiJson } from '../src/main/gemini-service.js';
import { decideBooleanAnswer, matchSelectAnswer, makeShortName, detectBrowserEngine } from '../src/main/auto-apply-bot.js';
import { DesktopStorage } from '../src/main/storage.js';
import { compareSemver } from '../src/main/semver.js';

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

test('Gemini JSON parser extracts JSON inside markdown code fences or prose', () => {
  assert.deepEqual(parseGeminiJson('```json\n[{"id":"1","score":95}]\n```'), [{ id: '1', score: 95 }]);
  assert.deepEqual(parseGeminiJson('Här är resultatet:\n{"ok":true}\nTack!'), { ok: true });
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
