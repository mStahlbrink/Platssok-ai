// Atomic disk-backed persistence for PlatsSök AI Desktop
// Stores profile (with OS-level safeStorage encryption for secrets),
// multi-CV profiles, application pipeline history, screenshots, CV PDFs, and UI/batch config.

import fs from 'node:fs';
import path from 'node:path';
import { createFormattedPdfBuffer } from './pdf-generator.js';

export const DEFAULT_REGION_ID = 'oLT3_Q9p_3nn'; // Östergötlands län

export const APPLICATION_STAGES = ['applied', 'test_pending', 'interview', 'offer', 'rejected'];

export const STAGE_LABELS_SV = {
  applied: 'Ansökt',
  test_pending: 'Test väntar',
  interview: 'Intervju',
  offer: 'Erbjudande',
  rejected: 'Avslag'
};

export const DEFAULT_CV_TEMPLATE = [
  'DITT NAMN',
  'Din stad | Telefon | din.epost@example.se',
  '',
  'PROFIL',
  'Serviceinriktad, ansvarsfull och lugn medarbetare med erfarenhet av kundbemötande,',
  'försäljning, administration och strukturerat teamwork.',
  '',
  'ARBETSLIVSERFARENHET',
  '- Service & försäljning: Kundkontakt, kassahantering, problemlösning och ordning.',
  '- Administration: God datorvana, snabb inlärning i nya system och noggrannhet.',
  '',
  'SPRÅK & ÖVRIGT',
  '- Svenska och Engelska',
  '- Flexibel gällande arbetstider och redo att börja omgående'
].join('\n');

export const DEFAULT_LETTER_TEMPLATE = [
  'Hej!',
  '',
  'Jag söker nu nya möjligheter där jag kan bidra med min arbetsmoral, mitt lugn och mitt engagemang för god service och samarbete.',
  '',
  'Jag lär mig nya rutiner och system snabbt, trivs både i team och med självständiga uppgifter och är flexibel kring arbetstider.',
  '',
  'Jag ser fram emot möjligheten att berätta mer om hur jag kan bidra till ert team.',
  '',
  'Vänliga hälsningar,',
  'Ditt namn'
].join('\n');

export const DEFAULT_PROFILE = {
  name: '',
  email: '',
  phone: '',
  city: '',
  postalCode: '',
  address: '',
  link: '',
  tone: 'Professionell, varm och engagerad',
  lang: 'Svenska',
  apiKey: '',
  trafiklabApiKey: '',
  cvSummary: DEFAULT_CV_TEMPLATE,
  letter: DEFAULT_LETTER_TEMPLATE,
  notes: '',
  salutation: 'Herr',
  source: 'Arbetsförmedlingen / Platsbanken',
  visibility: 'Enbart för tjänster som jag aktivt söker',
  age: '',
  license: 'Inget körkort',
  forklift: 'Inget truckkort',
  workPermit: 'Ja',
  salary: 'Enligt kollektivavtal',
  startDate: 'Omgående',
  axfoodEmail: '',
  axfoodPassword: '',
  axfoodWorkedBefore: 'Nej',
  axfoodWorkingNow: 'Nej',
  personalIdCountry: 'Sverige',
  personalIdType: 'Personnummer',
  personalNumber: '',
  salesServiceExp: '3-Längre än 1 år',
  groceryExp: '1-Ingen erfarenhet',
  shiftEarlyMorning: 'Ja',
  shiftDaytime: 'Ja',
  shiftEvening: 'Ja',
  shiftWeekend: 'Ja',
  activeCvProfileId: 'default',
  cvProfiles: [],
  customQA: [
    { q: 'Kan du arbeta skift, kvällar och helger?', a: 'Ja' },
    { q: 'Har du arbetstillstånd i Sverige?', a: 'Ja' },
    { q: 'Talar och skriver du svenska obehindrat?', a: 'Ja' }
  ]
};

export const DEFAULT_SETTINGS = {
  theme: 'dark',
  autoApplyEnabled: true,
  autoSubmit: true,
  showBrowser: false,
  autoReportIssues: true,
  minimizeToTray: false,
  startAtLogin: false,
  atsSessionsSavedAt: null,
  issueInboxDir: '',
  homeCoords: null, // { query, lat, lon, label }
  hiddenJobIds: [],
  blockedEmployers: [],
  savedJobs: [],
  customExcludeKeywords: [],
  customIncludeKeywords: [],
  savedSearches: [],
  lastSearch: null,
  seenRadarJobIds: [],
  lastRadarScanAt: null,
  dismissedTrainingQuestions: [],
  trainingScannedJobIds: [],
  trainingNextOffset: 0,
  autoConfig: {
    q: '',
    region: DEFAULT_REGION_ID,
    cat: '',
    radiusKm: 0,
    maxCommuteMin: 0,
    published: 'all',
    limit: 5,
    delay: 4,
    realistic: true,
    skipApplied: true,
    useAiGate: true,
    minMatchScore: 70
  },
  windowBounds: null
};

export const SECRET_FIELDS = ['apiKey', 'trafiklabApiKey', 'axfoodPassword', 'personalNumber'];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function sanitizeId(id) {
  return String(id || 'item').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
}

function csvCell(val) {
  const s = String(val == null ? '' : val).replace(/\r?\n/g, ' ').trim();
  if (/[;"\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Generate a UTF-8 BOM semicolon-delimited CSV tailored for Swedish Excel
 * and Arbetsförmedlingen Aktivitetsrapport.
 */
export function buildActivityReportCsv(appliedJobs = [], { month = '' } = {}) {
  const monthPrefix = String(month || '').trim(); // e.g. "2026-12"
  const rows = (Array.isArray(appliedJobs) ? appliedJobs : []).filter((item) => {
    if (!item) return false;
    if (monthPrefix) {
      return String(item.appliedAt || '').startsWith(monthPrefix);
    }
    return true;
  });

  const header = ['Datum', 'Arbetsgivare', 'Tjänst', 'Ort', 'Bot-status', 'Steg', 'Anteckningar', 'Annons-URL'];
  const lines = [header.join(';')];

  for (const item of rows) {
    const dateStr = item.appliedAt ? String(item.appliedAt).slice(0, 10) : '';
    const stageKey = item.stage || (item.pendingTest ? 'test_pending' : 'applied');
    const stageLabel = STAGE_LABELS_SV[stageKey] || 'Ansökt';
    lines.push(
      [
        dateStr,
        item.employer || '',
        item.headline || '',
        item.municipality || '',
        item.statusLabel || item.status || '',
        stageLabel,
        item.notes || (item.pendingTest ? 'Väntande test/utvärdering' : ''),
        item.url || ''
      ]
        .map(csvCell)
        .join(';')
    );
  }

  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export function keywordMatchesText(keyword, text) {
  const kw = String(keyword || '').trim().toLowerCase();
  const hay = String(text || '').toLowerCase();
  if (kw.length < 2 || !hay) return false;
  // Use Unicode/Swedish-aware word boundaries for short acronyms (e.g., "it", "soc", "siem", "tech")
  // so "it" never falsely matches "servitör", "meriterande", "butik", or "kvalitet".
  if (kw.length <= 4 || /^[a-z0-9]+$/i.test(kw)) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`(?<![a-zåäö0-9])${escaped}(?![a-zåäö0-9])`, 'i');
    return rx.test(hay);
  }
  return hay.includes(kw);
}

export class DesktopStorage {
  constructor(baseDir, { safeStorage = null } = {}) {
    this.baseDir = baseDir;
    this.safeStorage = safeStorage;
    this.profileFile = path.join(baseDir, 'profile.json');
    this.appliedFile = path.join(baseDir, 'applied.json');
    this.settingsFile = path.join(baseDir, 'settings.json');
    this.cvMetaFile = path.join(baseDir, 'cv-meta.json');
    this.cvDir = path.join(baseDir, 'cv');
    this.screenshotsDir = path.join(baseDir, 'screenshots');
    this.sessionFile = path.join(baseDir, 'auto-apply-session.json');

    ensureDir(this.baseDir);
    ensureDir(this.cvDir);
    ensureDir(this.screenshotsDir);
  }

  canEncrypt() {
    try {
      return !!(this.safeStorage && this.safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  encryptSecret(val) {
    const str = String(val || '');
    if (!str) return '';
    if (!this.canEncrypt()) return str;
    try {
      return `enc:${this.safeStorage.encryptString(str).toString('base64')}`;
    } catch {
      return str;
    }
  }

  decryptSecret(val) {
    const str = String(val || '');
    if (!str) return '';
    if (str.startsWith('enc:') && this.canEncrypt()) {
      try {
        return this.safeStorage.decryptString(Buffer.from(str.slice(4), 'base64'));
      } catch {
        return '';
      }
    }
    return str.startsWith('enc:') ? '' : str;
  }

  loadProfile() {
    const raw = readJsonSafe(this.profileFile, null);
    if (!raw || typeof raw !== 'object') {
      return { ...DEFAULT_PROFILE, cvProfiles: [], customQA: [...DEFAULT_PROFILE.customQA] };
    }
    const merged = { ...DEFAULT_PROFILE, ...raw };
    for (const field of SECRET_FIELDS) {
      merged[field] = this.decryptSecret(merged[field]);
    }
    if (!Array.isArray(merged.customQA)) {
      merged.customQA = [...DEFAULT_PROFILE.customQA];
    }
    if (!Array.isArray(merged.cvProfiles)) {
      merged.cvProfiles = [];
    }
    if (!merged.activeCvProfileId) {
      merged.activeCvProfileId = 'default';
    }
    return merged;
  }

  saveProfile(profile) {
    const clean = { ...DEFAULT_PROFILE, ...(profile || {}) };
    if (!Array.isArray(clean.customQA)) clean.customQA = [];
    if (!Array.isArray(clean.cvProfiles)) clean.cvProfiles = [];
    if (!clean.activeCvProfileId) clean.activeCvProfileId = 'default';
    const toStore = { ...clean };
    for (const field of SECRET_FIELDS) {
      toStore[field] = this.encryptSecret(clean[field]);
    }
    writeJsonAtomic(this.profileFile, toStore);
    return clean;
  }

  hasSavedProfile() {
    return fs.existsSync(this.profileFile);
  }

  loadSettings() {
    const raw = readJsonSafe(this.settingsFile, null);
    if (!raw || typeof raw !== 'object') {
      return {
        ...DEFAULT_SETTINGS,
        autoConfig: { ...DEFAULT_SETTINGS.autoConfig }
      };
    }
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      autoConfig: { ...DEFAULT_SETTINGS.autoConfig, ...(raw.autoConfig || {}) }
    };
  }

  saveSettings(settings) {
    const current = this.loadSettings();
    const merged = {
      ...current,
      ...(settings || {}),
      autoConfig: {
        ...current.autoConfig,
        ...((settings && settings.autoConfig) || {})
      }
    };
    if (!Array.isArray(merged.hiddenJobIds)) merged.hiddenJobIds = [];
    if (!Array.isArray(merged.blockedEmployers)) merged.blockedEmployers = [];
    if (!Array.isArray(merged.savedJobs)) merged.savedJobs = [];
    if (!Array.isArray(merged.customExcludeKeywords)) merged.customExcludeKeywords = [];
    if (!Array.isArray(merged.customIncludeKeywords)) merged.customIncludeKeywords = [];
    if (!Array.isArray(merged.savedSearches)) merged.savedSearches = [];
    if (!Array.isArray(merged.seenRadarJobIds)) merged.seenRadarJobIds = [];
    if (!Array.isArray(merged.dismissedTrainingQuestions)) merged.dismissedTrainingQuestions = [];
    if (!Array.isArray(merged.trainingScannedJobIds)) merged.trainingScannedJobIds = [];
    merged.hiddenJobIds = merged.hiddenJobIds.slice(0, 1000);
    merged.savedJobs = merged.savedJobs.slice(0, 100);
    merged.seenRadarJobIds = merged.seenRadarJobIds.slice(0, 2000);
    merged.dismissedTrainingQuestions = merged.dismissedTrainingQuestions.slice(0, 300);
    merged.trainingScannedJobIds = merged.trainingScannedJobIds.slice(0, 2500);
    writeJsonAtomic(this.settingsFile, merged);
    return merged;
  }

  hideJob(jobId) {
    const s = this.loadSettings();
    const id = String(jobId || '').trim();
    if (!id) return s;
    const set = new Set(s.hiddenJobIds || []);
    set.add(id);
    return this.saveSettings({ hiddenJobIds: [...set] });
  }

  unhideJob(jobId) {
    const s = this.loadSettings();
    return this.saveSettings({
      hiddenJobIds: (s.hiddenJobIds || []).filter((x) => x !== jobId)
    });
  }

  blockEmployer(employerName) {
    const clean = String(employerName || '').trim();
    if (!clean) return this.loadSettings();
    const s = this.loadSettings();
    const exists = (s.blockedEmployers || []).some((e) => e.toLowerCase() === clean.toLowerCase());
    if (exists) return s;
    return this.saveSettings({ blockedEmployers: [clean, ...(s.blockedEmployers || [])] });
  }

  unblockEmployer(employerName) {
    const clean = String(employerName || '').trim().toLowerCase();
    const s = this.loadSettings();
    return this.saveSettings({
      blockedEmployers: (s.blockedEmployers || []).filter((e) => e.toLowerCase() !== clean)
    });
  }

  saveBookmarkJob(job) {
    if (!job || !job.id) return this.loadSettings();
    const s = this.loadSettings();
    const list = Array.isArray(s.savedJobs) ? [...s.savedJobs] : [];
    const compact = {
      id: String(job.id),
      headline: job.headline || 'Jobbannons',
      employer: job.employer || { name: '' },
      workplace_address: job.workplace_address || {},
      description: { text: String(job.description?.text || job.description?.text_formatted || '').slice(0, 6000) },
      publication_date: job.publication_date || null,
      application_deadline: job.application_deadline || null,
      employment_type: job.employment_type || null,
      working_hours_type: job.working_hours_type || null,
      occupation: job.occupation || null,
      occupation_field: job.occupation_field || null,
      remote_work: !!job.remote_work,
      driving_license_required: !!job.driving_license_required,
      webpage_url: job.webpage_url || '',
      application_details: job.application_details || {},
      application_contacts: Array.isArray(job.application_contacts) ? job.application_contacts.slice(0, 4) : [],
      _applyMeta: job._applyMeta || null,
      _ats: job._ats || null,
      _commute: job._commute || null,
      _distanceKm: typeof job._distanceKm === 'number' ? job._distanceKm : null,
      _matchedCv: job._matchedCv || null,
      _highlights: Array.isArray(job._highlights) ? job._highlights : [],
      _contacts: Array.isArray(job._contacts) ? job._contacts : [],
      _isExternal: !!job._isExternal,
      savedAt: new Date().toISOString()
    };
    const idx = list.findIndex((x) => String(x.id) === compact.id);
    if (idx >= 0) list[idx] = compact;
    else list.unshift(compact);
    return this.saveSettings({ savedJobs: list.slice(0, 100) });
  }

  removeBookmarkJob(jobId) {
    const id = String(jobId || '').trim();
    const s = this.loadSettings();
    return this.saveSettings({
      savedJobs: (s.savedJobs || []).filter((x) => String(x.id) !== id)
    });
  }

  saveSearchPreset(preset) {
    const s = this.loadSettings();
    const list = Array.isArray(s.savedSearches) ? [...s.savedSearches] : [];
    const cleanPreset = {
      id: preset.id || `preset_${Date.now().toString(36)}`,
      name: String(preset.name || 'Sparad sökning').trim().slice(0, 60),
      q: String(preset.q || ''),
      regions: Array.isArray(preset.regions) ? preset.regions : [],
      categories: Array.isArray(preset.categories) ? preset.categories : [],
      radiusKm: Number(preset.radiusKm) || 0,
      maxCommuteMin: Number(preset.maxCommuteMin) || 0,
      published: String(preset.published || 'all'),
      remote: !!preset.remote,
      realisticOnly: preset.realisticOnly !== false
    };
    const idx = list.findIndex((p) => p.id === cleanPreset.id || p.name.toLowerCase() === cleanPreset.name.toLowerCase());
    if (idx >= 0) list[idx] = cleanPreset;
    else list.unshift(cleanPreset);
    return this.saveSettings({ savedSearches: list.slice(0, 20) });
  }

  deleteSearchPreset(presetId) {
    const s = this.loadSettings();
    return this.saveSettings({
      savedSearches: (s.savedSearches || []).filter((p) => p.id !== presetId)
    });
  }

  markRadarJobsSeen(jobIds = []) {
    const s = this.loadSettings();
    const set = new Set([...(jobIds || []).map(String), ...(s.seenRadarJobIds || [])]);
    return this.saveSettings({
      seenRadarJobIds: [...set].slice(0, 2000),
      lastRadarScanAt: new Date().toISOString()
    });
  }

  dismissTrainingQuestion(question) {
    const clean = String(question || '').trim();
    if (!clean) return this.loadSettings();
    const s = this.loadSettings();
    const lower = clean.toLowerCase();
    const cur = Array.isArray(s.dismissedTrainingQuestions) ? s.dismissedTrainingQuestions : [];
    if (cur.some((x) => String(x).toLowerCase() === lower)) return s;
    return this.saveSettings({ dismissedTrainingQuestions: [clean, ...cur].slice(0, 300) });
  }

  resetTrainingHistory() {
    return this.saveSettings({
      trainingScannedJobIds: [],
      trainingNextOffset: 0,
      dismissedTrainingQuestions: []
    });
  }

  isJobBlockedOrHidden(job, settingsOverride = null) {
    if (!job) return true;
    const s = settingsOverride || this.loadSettings();
    if ((s.hiddenJobIds || []).includes(String(job.id))) return true;
    const emp = String(job.employer?.name || '').trim().toLowerCase();
    if (emp && (s.blockedEmployers || []).some((b) => b.toLowerCase() === emp)) return true;
    return false;
  }

  loadAppliedJobs() {
    const list = readJsonSafe(this.appliedFile, []);
    return Array.isArray(list) ? list : [];
  }

  saveAppliedJobs(list) {
    const capped = (Array.isArray(list) ? list : []).slice(0, 500);
    writeJsonAtomic(this.appliedFile, capped);
    return capped;
  }

  upsertAppliedJob(record) {
    const list = this.loadAppliedJobs();
    const safeId = sanitizeId(record.jobId || `job_${Date.now()}`);
    let screenshotPath = record.screenshotPath || '';

    if (record.screenshotBase64) {
      screenshotPath = path.join(this.screenshotsDir, `${safeId}.jpg`);
      fs.writeFileSync(screenshotPath, Buffer.from(record.screenshotBase64, 'base64'));
    }

    const storedRecord = { ...record, screenshotPath };
    delete storedRecord.screenshotBase64;
    delete storedRecord.screenshot;

    const idx = list.findIndex((x) => String(x.jobId) === String(storedRecord.jobId));
    const existing = idx >= 0 ? list[idx] : null;

    // Preserve user stage/notes across retries, and auto-flag pendingTest -> 'test_pending'
    const existingStage = existing?.stage || 'applied';
    const nextStage = storedRecord.stage
      ? storedRecord.stage
      : storedRecord.pendingTest && existingStage === 'applied'
        ? 'test_pending'
        : existingStage;

    const finalRecord = {
      ...(existing || {}),
      ...storedRecord,
      stage: APPLICATION_STAGES.includes(nextStage) ? nextStage : 'applied',
      notes: storedRecord.notes !== undefined ? storedRecord.notes : existing?.notes || '',
      pendingTest: storedRecord.pendingTest !== undefined ? !!storedRecord.pendingTest : !!existing?.pendingTest,
      pendingTestUrl: storedRecord.pendingTestUrl !== undefined ? storedRecord.pendingTestUrl : existing?.pendingTestUrl || '',
      contacts: Array.isArray(storedRecord.contacts) && storedRecord.contacts.length ? storedRecord.contacts : existing?.contacts || [],
      jobDescription: storedRecord.jobDescription || existing?.jobDescription || ''
    };

    if (idx >= 0) {
      list[idx] = finalRecord;
    } else {
      list.unshift(finalRecord);
    }
    this.saveAppliedJobs(list);
    return finalRecord;
  }

  updateAppliedJobMeta(jobId, patch = {}) {
    const list = this.loadAppliedJobs();
    const idx = list.findIndex((x) => String(x.jobId) === String(jobId));
    if (idx < 0) return list;
    const cur = list[idx];
    const next = { ...cur };
    if (patch.stage && APPLICATION_STAGES.includes(patch.stage)) {
      next.stage = patch.stage;
      if (patch.stage !== 'test_pending' && cur.pendingTest && patch.clearPendingTest !== false) {
        next.pendingTest = false;
      }
    }
    if (patch.notes !== undefined) {
      next.notes = String(patch.notes || '').slice(0, 2000);
    }
    if (patch.pendingTest !== undefined) {
      next.pendingTest = !!patch.pendingTest;
    }
    if (patch.interviewPrep !== undefined) {
      next.interviewPrep = String(patch.interviewPrep || '').slice(0, 12000);
    }
    list[idx] = next;
    this.saveAppliedJobs(list);
    return list;
  }

  deleteAppliedJob(jobId) {
    const list = this.loadAppliedJobs();
    const target = list.find((x) => String(x.jobId) === String(jobId));
    if (target?.screenshotPath && fs.existsSync(target.screenshotPath)) {
      try {
        fs.unlinkSync(target.screenshotPath);
      } catch {}
    }
    const next = list.filter((x) => String(x.jobId) !== String(jobId));
    this.saveAppliedJobs(next);
    return next;
  }

  clearAppliedJobs() {
    try {
      for (const file of fs.readdirSync(this.screenshotsDir)) {
        fs.unlinkSync(path.join(this.screenshotsDir, file));
      }
    } catch {}
    this.saveAppliedJobs([]);
    return [];
  }

  getScreenshotBase64(jobId) {
    const list = this.loadAppliedJobs();
    const item = list.find((x) => String(x.jobId) === String(jobId));
    const p = item?.screenshotPath || path.join(this.screenshotsDir, `${sanitizeId(jobId)}.jpg`);
    if (p && fs.existsSync(p)) {
      return fs.readFileSync(p).toString('base64');
    }
    return '';
  }

  ensureCvPdf(profile) {
    const meta = readJsonSafe(this.cvMetaFile, null);
    if (meta && meta.filePath && fs.existsSync(meta.filePath)) {
      const stat = fs.statSync(meta.filePath);
      return {
        name: meta.name,
        filePath: meta.filePath,
        sizeKb: Math.max(1, Math.round(stat.size / 1024)),
        isDefault: !!meta.isDefault
      };
    }
    return this.regenerateDefaultCvPdf(profile);
  }

  regenerateDefaultCvPdf(profile) {
    const cleanName = (profile?.name || 'Kandidat').trim();
    const fileName = `${cleanName} CV.pdf`;
    const filePath = path.join(this.cvDir, 'default-cv.pdf');
    const text = profile?.cvSummary || DEFAULT_CV_TEMPLATE;
    const buf = createFormattedPdfBuffer(text);
    fs.writeFileSync(filePath, buf);
    const meta = {
      name: fileName,
      filePath,
      isDefault: true
    };
    writeJsonAtomic(this.cvMetaFile, meta);
    return {
      ...meta,
      sizeKb: Math.max(1, Math.round(buf.length / 1024))
    };
  }

  saveUploadedCvPdf(sourcePath, originalName) {
    const destName = originalName || path.basename(sourcePath) || 'CV.pdf';
    const destPath = path.join(this.cvDir, 'uploaded-cv.pdf');
    fs.copyFileSync(sourcePath, destPath);
    const stat = fs.statSync(destPath);
    const meta = {
      name: destName,
      filePath: destPath,
      isDefault: false
    };
    writeJsonAtomic(this.cvMetaFile, meta);
    return {
      ...meta,
      sizeKb: Math.max(1, Math.round(stat.size / 1024))
    };
  }

  getCvBase64(profile) {
    const cv = this.ensureCvPdf(profile);
    return {
      ...cv,
      base64: fs.existsSync(cv.filePath) ? fs.readFileSync(cv.filePath).toString('base64') : ''
    };
  }

  // ==================== MULTI-CV PROFILES ====================
  listCvProfiles(profileOverride = null) {
    const profile = profileOverride || this.loadProfile();
    const primaryCv = this.ensureCvPdf(profile);
    const primaryEntry = {
      id: 'default',
      name: 'Standard-CV',
      keywords: [],
      cvSummary: profile.cvSummary || DEFAULT_CV_TEMPLATE,
      letter: profile.letter || DEFAULT_LETTER_TEMPLATE,
      cvFileName: primaryCv.name,
      cvFilePath: primaryCv.filePath,
      cvSizeKb: primaryCv.sizeKb,
      cvIsDefault: primaryCv.isDefault,
      isPrimary: true
    };

    const extras = (Array.isArray(profile.cvProfiles) ? profile.cvProfiles : [])
      .filter((p) => p && p.id && p.id !== 'default')
      .map((p) => {
        const hasFile = p.cvFilePath && fs.existsSync(p.cvFilePath);
        const sizeKb = hasFile ? Math.max(1, Math.round(fs.statSync(p.cvFilePath).size / 1024)) : primaryCv.sizeKb;
        return {
          id: String(p.id),
          name: String(p.name || 'Extra CV-profil').trim().slice(0, 60),
          keywords: Array.isArray(p.keywords)
            ? p.keywords.map((k) => String(k).trim()).filter(Boolean)
            : String(p.keywords || '')
                .split(/[,;\n]+/)
                .map((k) => k.trim())
                .filter(Boolean),
          cvSummary: p.cvSummary || profile.cvSummary || DEFAULT_CV_TEMPLATE,
          letter: p.letter || profile.letter || DEFAULT_LETTER_TEMPLATE,
          cvFileName: hasFile ? p.cvFileName || path.basename(p.cvFilePath) : primaryCv.name,
          cvFilePath: hasFile ? p.cvFilePath : primaryCv.filePath,
          cvSizeKb: sizeKb,
          cvIsDefault: !hasFile,
          isPrimary: false
        };
      });

    return [primaryEntry, ...extras];
  }

  saveCvProfile(entry = {}) {
    const profile = this.loadProfile();
    const id = entry.id && entry.id !== 'default' ? sanitizeId(entry.id) : `cvp_${Date.now().toString(36)}`;
    const cleanKeywords = Array.isArray(entry.keywords)
      ? entry.keywords.map((k) => String(k).trim()).filter(Boolean)
      : String(entry.keywords || '')
          .split(/[,;\n]+/)
          .map((k) => k.trim())
          .filter(Boolean);

    const list = Array.isArray(profile.cvProfiles) ? [...profile.cvProfiles] : [];
    const idx = list.findIndex((p) => p.id === id);
    const existing = idx >= 0 ? list[idx] : {};

    const nextEntry = {
      id,
      name: String(entry.name || existing.name || 'Ny CV-profil').trim().slice(0, 60),
      keywords: cleanKeywords,
      cvSummary: entry.cvSummary !== undefined ? String(entry.cvSummary) : existing.cvSummary || profile.cvSummary || '',
      letter: entry.letter !== undefined ? String(entry.letter) : existing.letter || profile.letter || '',
      cvFileName: existing.cvFileName || '',
      cvFilePath: existing.cvFilePath || ''
    };

    if (idx >= 0) list[idx] = nextEntry;
    else list.push(nextEntry);

    const savedProfile = this.saveProfile({
      ...profile,
      cvProfiles: list.slice(0, 8),
      activeCvProfileId: entry.makeActive ? id : profile.activeCvProfileId || 'default'
    });
    return { profile: savedProfile, cvProfiles: this.listCvProfiles(savedProfile), savedId: id };
  }

  uploadCvPdfForProfile(profileId, sourcePath, originalName) {
    if (!profileId || profileId === 'default') {
      const cv = this.saveUploadedCvPdf(sourcePath, originalName);
      const profile = this.loadProfile();
      return { profile, cv, cvProfiles: this.listCvProfiles(profile) };
    }
    const profile = this.loadProfile();
    const list = Array.isArray(profile.cvProfiles) ? [...profile.cvProfiles] : [];
    const idx = list.findIndex((p) => p.id === profileId);
    if (idx < 0) {
      throw new Error('Hittade inte CV-profilen.');
    }
    const destName = originalName || path.basename(sourcePath) || 'CV.pdf';
    const destPath = path.join(this.cvDir, `profile-${sanitizeId(profileId)}.pdf`);
    fs.copyFileSync(sourcePath, destPath);
    list[idx] = { ...list[idx], cvFileName: destName, cvFilePath: destPath };
    const savedProfile = this.saveProfile({ ...profile, cvProfiles: list });
    return {
      profile: savedProfile,
      cv: this.ensureCvPdf(savedProfile),
      cvProfiles: this.listCvProfiles(savedProfile)
    };
  }

  deleteCvProfile(profileId) {
    if (!profileId || profileId === 'default') {
      const profile = this.loadProfile();
      return { profile, cvProfiles: this.listCvProfiles(profile) };
    }
    const profile = this.loadProfile();
    const list = Array.isArray(profile.cvProfiles) ? [...profile.cvProfiles] : [];
    const target = list.find((p) => p.id === profileId);
    if (target?.cvFilePath && target.cvFilePath.includes('profile-') && fs.existsSync(target.cvFilePath)) {
      try {
        fs.unlinkSync(target.cvFilePath);
      } catch {}
    }
    const nextList = list.filter((p) => p.id !== profileId);
    const nextActive = profile.activeCvProfileId === profileId ? 'default' : profile.activeCvProfileId || 'default';
    const savedProfile = this.saveProfile({ ...profile, cvProfiles: nextList, activeCvProfileId: nextActive });
    return { profile: savedProfile, cvProfiles: this.listCvProfiles(savedProfile) };
  }

  resolveCvProfileForJob(profile, job = null, preferredProfileId = '') {
    const profiles = this.listCvProfiles(profile);
    if (preferredProfileId) {
      const explicit = profiles.find((p) => p.id === preferredProfileId);
      if (explicit) return { ...explicit, matchMode: 'manual' };
    }
    if (job) {
      const titleHay = `${job.headline || ''} ${job.occupation?.label || ''} ${job.occupation_field?.label || ''}`;
      const descHay = String(job.description?.text || job.description?.text_formatted || '').slice(0, 1200);
      let best = null;
      let bestScore = 0;
      for (const p of profiles) {
        if (p.isPrimary || !p.keywords?.length) continue;
        let titleHits = 0;
        let descHits = 0;
        for (const kw of p.keywords) {
          if (keywordMatchesText(kw, titleHay)) titleHits++;
          else if (keywordMatchesText(kw, descHay)) descHits++;
        }
        // Require either a strong title/occupation/field match OR 2+ distinct body matches
        // so unrelated retail ads mentioning "IT-vana" don't falsely trigger a tech CV.
        const score = titleHits > 0 ? titleHits * 3 + descHits : descHits >= 2 ? descHits : 0;
        if (score > bestScore) {
          bestScore = score;
          best = p;
        }
      }
      if (best) return { ...best, matchMode: 'auto' };
    }
    const active = profiles.find((p) => p.id === (profile?.activeCvProfileId || 'default')) || profiles[0];
    return { ...active, matchMode: 'default' };
  }

  // ==================== SAFE BACKUP EXPORT / IMPORT ====================
  exportBackup({ includeSecrets = false, includeCvPdf = true } = {}) {
    const profile = this.loadProfile();
    const exportProfile = { ...profile };
    if (!includeSecrets) {
      for (const field of SECRET_FIELDS) {
        exportProfile[field] = '';
      }
    }

    const cv = this.ensureCvPdf(profile);
    let embeddedCv = null;
    if (includeCvPdf && cv.filePath && !cv.isDefault && fs.existsSync(cv.filePath)) {
      embeddedCv = {
        name: cv.name,
        base64: fs.readFileSync(cv.filePath).toString('base64')
      };
    }

    return {
      exportedAt: new Date().toISOString(),
      appVersion: '4.7.0',
      includesSecrets: !!includeSecrets,
      profile: exportProfile,
      settings: this.loadSettings(),
      appliedJobs: this.loadAppliedJobs(),
      uploadedCv: embeddedCv
    };
  }

  importBackup(data) {
    if (!data || typeof data !== 'object') {
      throw new Error('Ogiltig backup-fil.');
    }
    if (data.profile && typeof data.profile === 'object') {
      const existing = this.loadProfile();
      const mergedProfile = { ...data.profile };
      // Preserve local secrets if backup was exported without secrets
      for (const field of SECRET_FIELDS) {
        if (!mergedProfile[field] && existing[field]) {
          mergedProfile[field] = existing[field];
        }
      }
      this.saveProfile(mergedProfile);
    }
    if (data.settings && typeof data.settings === 'object') {
      this.saveSettings(data.settings);
    }
    if (Array.isArray(data.appliedJobs)) {
      this.saveAppliedJobs(data.appliedJobs);
    }
    if (data.uploadedCv?.base64 && data.uploadedCv?.name) {
      const destPath = path.join(this.cvDir, 'uploaded-cv.pdf');
      fs.writeFileSync(destPath, Buffer.from(data.uploadedCv.base64, 'base64'));
      writeJsonAtomic(this.cvMetaFile, {
        name: String(data.uploadedCv.name).slice(0, 120),
        filePath: destPath,
        isDefault: false
      });
    }
    return {
      profile: this.loadProfile(),
      settings: this.loadSettings(),
      appliedJobs: this.loadAppliedJobs()
    };
  }
}
