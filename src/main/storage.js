// Atomic disk-backed persistence for PlatsSök AI Desktop
// Stores profile (with optional OS-level safeStorage encryption for secrets),
// application history, screenshots as separate JPEG files, CV PDF on disk, and UI/batch config.

import fs from 'node:fs';
import path from 'node:path';
import { createFormattedPdfBuffer } from './pdf-generator.js';

export const DEFAULT_REGION_ID = 'oLT3_Q9p_3nn'; // Östergötlands län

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
  savedSearches: [],
  seenRadarJobIds: [],
  lastRadarScanAt: null,
  autoConfig: {
    q: '',
    region: DEFAULT_REGION_ID,
    cat: '',
    radiusKm: 0,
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

const SECRET_FIELDS = ['apiKey', 'trafiklabApiKey', 'axfoodPassword', 'personalNumber'];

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
      return { ...DEFAULT_PROFILE, customQA: [...DEFAULT_PROFILE.customQA] };
    }
    const merged = { ...DEFAULT_PROFILE, ...raw };
    for (const field of SECRET_FIELDS) {
      merged[field] = this.decryptSecret(merged[field]);
    }
    if (!Array.isArray(merged.customQA)) {
      merged.customQA = [...DEFAULT_PROFILE.customQA];
    }
    return merged;
  }

  saveProfile(profile) {
    const clean = { ...DEFAULT_PROFILE, ...(profile || {}) };
    if (!Array.isArray(clean.customQA)) clean.customQA = [];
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
    if (!Array.isArray(merged.savedSearches)) merged.savedSearches = [];
    if (!Array.isArray(merged.seenRadarJobIds)) merged.seenRadarJobIds = [];
    merged.hiddenJobIds = merged.hiddenJobIds.slice(0, 1000);
    merged.seenRadarJobIds = merged.seenRadarJobIds.slice(0, 2000);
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

    const idx = list.findIndex((x) => x.jobId === storedRecord.jobId);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...storedRecord };
    } else {
      list.unshift(storedRecord);
    }
    this.saveAppliedJobs(list);
    return storedRecord;
  }

  deleteAppliedJob(jobId) {
    const list = this.loadAppliedJobs();
    const target = list.find((x) => x.jobId === jobId);
    if (target?.screenshotPath && fs.existsSync(target.screenshotPath)) {
      try {
        fs.unlinkSync(target.screenshotPath);
      } catch {}
    }
    const next = list.filter((x) => x.jobId !== jobId);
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
    const item = list.find((x) => x.jobId === jobId);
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

  exportBackup() {
    return {
      exportedAt: new Date().toISOString(),
      appVersion: '4.0.0',
      profile: this.loadProfile(),
      settings: this.loadSettings(),
      appliedJobs: this.loadAppliedJobs()
    };
  }

  importBackup(data) {
    if (!data || typeof data !== 'object') {
      throw new Error('Ogiltig backup-fil.');
    }
    if (data.profile && typeof data.profile === 'object') {
      this.saveProfile(data.profile);
    }
    if (data.settings && typeof data.settings === 'object') {
      this.saveSettings(data.settings);
    }
    if (Array.isArray(data.appliedJobs)) {
      this.saveAppliedJobs(data.appliedJobs);
    }
    return {
      profile: this.loadProfile(),
      settings: this.loadSettings(),
      appliedJobs: this.loadAppliedJobs()
    };
  }
}
