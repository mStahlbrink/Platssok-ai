// PlatsSök AI Desktop v4.7 — Electron Main Process
import { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Notification, Tray, Menu, nativeImage } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DesktopStorage, DEFAULT_REGION_ID, buildActivityReportCsv } from './storage.js';
import { searchJobs, fetchOccupationFields, deduplicateJobs } from './jobtech-service.js';
import { isJobRealisticForProfile } from './cv-filter.js';
import { geocodeSwedishLocation } from './geocoder.js';
import { enrichJobsWithCommute, fetchResRobotTransitTrip } from './commute-service.js';
import { createApplicationEmlBuffer, buildGmailComposeUrl } from './eml-generator.js';
import {
  testGeminiConnection,
  generateTailoredCoverLetter,
  extractCvTextFromPdfWithAI,
  generateInterviewPrepWithAI,
  analyzeJobMatchWithAI,
  generateFollowUpEmailWithAI,
  rankJobsWithAI,
  scoreBatchJobsWithAI,
  scanMissingQuestionsWithAI,
  solveFormQuestionsWithAI,
  getCachedModel,
  cleanApiKey
} from './gemini-service.js';
import {
  fetchExternalJobFromUrl,
  buildExternalJobObject,
  extractJobHighlights,
  extractRecruiterContacts
} from './external-job-service.js';
import {
  AutoApplyEngine,
  ENGINE_VERSION,
  detectBrowserEngine,
  installPlaywrightChromium
} from './auto-apply-bot.js';
import { createFormattedPdfBase64 } from './pdf-generator.js';
import { AppUpdater } from './updater.js';
import {
  IssueReporter,
  resolveDefaultInboxDir,
  shouldAutoReportFailure
} from './issue-reporter.js';
import {
  computeAtsReadiness,
  harvestUnansweredFromHistory,
  detectCustomQAConflicts,
  categorizeQuestionText
} from './training-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

let mainWindow = null;
let storage = null;
let autoEngine = null;
let appUpdater = null;
let issueReporter = null;
let tray = null;
let isQuitting = false;

function hasDriversLicense(profile) {
  const lic = String(profile?.license || '').toLowerCase();
  return lic.includes('körkort') && !lic.includes('inget');
}

function showAndFocusWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function syncSystemTrayAndLoginItem(settings) {
  const wantTray = Boolean(settings?.minimizeToTray);
  if (wantTray && !tray) {
    try {
      const icoPath = path.join(ROOT_DIR, 'assets', 'icon.ico');
      const pngPath = path.join(ROOT_DIR, 'assets', 'icon.png');
      const chosen = fs.existsSync(icoPath) ? icoPath : pngPath;
      const img = nativeImage.createFromPath(chosen).resize({ width: 16, height: 16 });
      tray = new Tray(img);
      tray.setToolTip('PlatsSök AI — Jobb-radar aktiv i bakgrunden');
      tray.on('click', showAndFocusWindow);
      tray.on('double-click', showAndFocusWindow);
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: 'Öppna PlatsSök AI', click: showAndFocusWindow },
          {
            label: 'Skanna Jobb-radar nu',
            click: () => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('tray:scan-radar');
              }
            }
          },
          { type: 'separator' },
          {
            label: 'Avsluta PlatsSök AI',
            click: () => {
              isQuitting = true;
              app.quit();
            }
          }
        ])
      );
    } catch {
      tray = null;
    }
  } else if (!wantTray && tray) {
    tray.destroy();
    tray = null;
  }

  // Only configure Windows autostart when running as the packaged desktop app
  if (app.isPackaged && typeof app.setLoginItemSettings === 'function') {
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(settings?.startAtLogin) });
    } catch {}
  }
}

// Ensure dev mode and packaged Windows installer always share the exact same %APPDATA%\PlatsSök AI folder
app.setName('PlatsSök AI');

// Prevent duplicate instances of the desktop app
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

function getTitleBarColors(theme) {
  if (theme === 'light') {
    return { color: '#f1f5f9', symbolColor: '#0f172a', height: 40 };
  }
  return { color: '#0d111a', symbolColor: '#e2e8f0', height: 40 };
}

function createWindow() {
  const settings = storage.loadSettings();
  const bounds = settings.windowBounds || {};
  const isDark = settings.theme !== 'light';

  const iconPath = path.join(ROOT_DIR, 'assets', 'icon.png');

  mainWindow = new BrowserWindow({
    width: Math.max(1024, Number(bounds.width) || 1360),
    height: Math.max(700, Number(bounds.height) || 880),
    minWidth: 960,
    minHeight: 660,
    x: typeof bounds.x === 'number' ? bounds.x : undefined,
    y: typeof bounds.y === 'number' ? bounds.y : undefined,
    backgroundColor: isDark ? '#0b0e14' : '#f8fafc',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    title: 'PlatsSök AI',
    titleBarStyle: 'hidden',
    titleBarOverlay: getTitleBarColors(isDark ? 'dark' : 'light'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });

  mainWindow.setMenuBarVisibility(false);

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  // Save window size/position cleanly on resize/move
  let boundsTimer = null;
  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const b = mainWindow.getBounds();
      storage.saveSettings({ windowBounds: b });
    }, 500);
  };
  mainWindow.on('resize', persistBounds);
  mainWindow.on('move', persistBounds);

  // Minimize cleanly to System Tray when enabled so 24h Jobb-radar keeps running quietly
  mainWindow.on('close', (e) => {
    if (!isQuitting && storage?.loadSettings()?.minimizeToTray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  // Open any external links in the user's real browser, never inside the desktop app window
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.loadFile(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'));
}

async function ensureHomeCoords(profile, settings) {
  const city = String(profile?.city || '').trim();
  const postalCode = String(profile?.postalCode || '').trim();
  if (!city && !postalCode) return null;

  const queryKey = `${city}|${postalCode}`.toLowerCase();
  const cached = settings?.homeCoords;
  if (
    cached &&
    cached.query === queryKey &&
    Number.isFinite(cached.lat) &&
    Number.isFinite(cached.lon)
  ) {
    return cached;
  }

  const geo = await geocodeSwedishLocation(city, postalCode).catch(() => null);
  if (!geo) return null;
  const savedCoords = {
    query: queryKey,
    lat: geo.lat,
    lon: geo.lon,
    label: geo.label || city || postalCode
  };
  storage.saveSettings({ homeCoords: savedCoords });
  return savedCoords;
}

function registerIpcHandlers() {
  ipcMain.handle('app:info', () => ({
    name: 'PlatsSök AI',
    version: app.getVersion() || '4.0.0',
    engineVersion: ENGINE_VERSION,
    platform: process.platform,
    userDataDir: app.getPath('userData'),
    encryptedSecrets: storage.canEncrypt()
  }));

  ipcMain.handle('app:set-theme-overlay', (_event, theme) => {
    if (mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setTitleBarOverlay === 'function') {
      mainWindow.setTitleBarOverlay(getTitleBarColors(theme));
    }
    storage.saveSettings({ theme: theme === 'light' ? 'light' : 'dark' });
    return { ok: true };
  });

  ipcMain.handle('app:open-external', async (_event, url) => {
    if (typeof url === 'string' && /^(https?:|mailto:)/i.test(url)) {
      await shell.openExternal(url);
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('app:notify', (_event, { title, body }) => {
    if (Notification.isSupported()) {
      new Notification({ title: String(title || 'PlatsSök AI'), body: String(body || '') }).show();
    }
    return { ok: true };
  });

  // Storage
  ipcMain.handle('storage:load-all', () => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const appliedJobs = storage.loadAppliedJobs();
    const cv = storage.ensureCvPdf(profile);
    const cvProfiles = storage.listCvProfiles(profile);
    return { profile, settings, appliedJobs, cv, cvProfiles };
  });

  ipcMain.handle('storage:save-profile', (_event, profile) => {
    const saved = storage.saveProfile(profile);
    const cvMeta = storage.ensureCvPdf(saved);
    if (cvMeta.isDefault) {
      storage.regenerateDefaultCvPdf(saved);
    }
    return { profile: saved, cv: storage.ensureCvPdf(saved), cvProfiles: storage.listCvProfiles(saved) };
  });

  ipcMain.handle('storage:save-settings', (_event, settings) => {
    const saved = storage.saveSettings(settings);
    syncSystemTrayAndLoginItem(saved);
    return saved;
  });

  ipcMain.handle('storage:update-applied-meta', (_event, { jobId, stage, notes, pendingTest } = {}) => {
    return storage.updateAppliedJobMeta(jobId, { stage, notes, pendingTest });
  });

  ipcMain.handle('applied:export-csv', async (_event, { month = '' } = {}) => {
    const applied = storage.loadAppliedJobs();
    const csv = buildActivityReportCsv(applied, { month });
    const suffix = month || new Date().toISOString().slice(0, 7);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Exportera Aktivitetsrapport (CSV)',
      defaultPath: `platssok-aktivitetsrapport-${suffix}.csv`,
      filters: [{ name: 'CSV (Excel / Aktivitetsrapport)', extensions: ['csv'] }]
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    fs.writeFileSync(res.filePath, csv, 'utf8');
    return { canceled: false, filePath: res.filePath, count: Math.max(0, csv.trim().split('\n').length - 1) };
  });

  ipcMain.handle('storage:delete-applied', (_event, jobId) => {
    return storage.deleteAppliedJob(jobId);
  });

  ipcMain.handle('storage:clear-applied', () => {
    return storage.clearAppliedJobs();
  });

  ipcMain.handle('storage:get-screenshot', (_event, jobId) => {
    return storage.getScreenshotBase64(jobId);
  });

  // CV PDF & Multi-CV Profile Management
  ipcMain.handle('cv:upload-dialog', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Välj ditt CV (PDF)',
      properties: ['openFile'],
      filters: [{ name: 'PDF-dokument', extensions: ['pdf'] }]
    });
    if (res.canceled || !res.filePaths?.length) return { canceled: true };
    const src = res.filePaths[0];
    const cv = storage.saveUploadedCvPdf(src, path.basename(src));
    const profile = storage.loadProfile();
    return { canceled: false, cv, cvProfiles: storage.listCvProfiles(profile) };
  });

  ipcMain.handle('cv:extract-text', async (_event, { profileId = 'default' } = {}) => {
    const profile = storage.loadProfile();
    const resolved = storage.resolveCvProfileForJob(profile, null, profileId);
    if (!resolved?.cvFilePath || !fs.existsSync(resolved.cvFilePath)) {
      return { ok: false, text: '', error: 'Ingen uppladdad PDF-fil hittades.' };
    }
    const buf = fs.readFileSync(resolved.cvFilePath);
    return extractCvTextFromPdfWithAI(buf, profile);
  });

  ipcMain.handle('cv:profiles-save', (_event, entry) => {
    return storage.saveCvProfile(entry || {});
  });

  ipcMain.handle('cv:profiles-upload-pdf', async (_event, profileId) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Välj CV-PDF för denna profil',
      properties: ['openFile'],
      filters: [{ name: 'PDF-dokument', extensions: ['pdf'] }]
    });
    if (res.canceled || !res.filePaths?.length) return { canceled: true };
    const src = res.filePaths[0];
    const out = storage.uploadCvPdfForProfile(profileId, src, path.basename(src));
    return { canceled: false, ...out };
  });

  ipcMain.handle('cv:profiles-delete', (_event, profileId) => {
    return storage.deleteCvProfile(profileId);
  });

  ipcMain.handle('cv:profiles-set-active', (_event, profileId) => {
    const profile = storage.loadProfile();
    const saved = storage.saveProfile({ ...profile, activeCvProfileId: profileId || 'default' });
    return { profile: saved, cvProfiles: storage.listCvProfiles(saved) };
  });

  ipcMain.handle('cv:open', async () => {
    const profile = storage.loadProfile();
    const cv = storage.ensureCvPdf(profile);
    if (cv.filePath && fs.existsSync(cv.filePath)) {
      await shell.openPath(cv.filePath);
      return { ok: true };
    }
    return { ok: false, error: 'Ingen CV-fil hittades.' };
  });

  ipcMain.handle('cv:reset', () => {
    const profile = storage.loadProfile();
    const cv = storage.regenerateDefaultCvPdf(profile);
    return { ok: true, cv };
  });

  ipcMain.handle('cv:reveal-folder', () => {
    const profile = storage.loadProfile();
    const cv = storage.ensureCvPdf(profile);
    if (cv.filePath && fs.existsSync(cv.filePath)) {
      shell.showItemInFolder(cv.filePath);
      return { ok: true, filePath: cv.filePath };
    }
    return { ok: false, error: 'Ingen CV-fil hittades.' };
  });

  // Email-only Job Application Helpers (.eml with pre-attached CV PDF + Gmail compose)
  ipcMain.handle('email:open-draft', async (_event, { job, coverLetter, cvProfileId = '', recordApplied = true } = {}) => {
    const profile = storage.loadProfile();
    const resolvedCv = storage.resolveCvProfileForJob(profile, job, cvProfileId);
    const cv = { filePath: resolvedCv.cvFilePath, name: resolvedCv.cvFileName };
    const to = String(job?._applyMeta?.email || job?.application_details?.email || '').trim();
    if (!to) {
      return { ok: false, error: 'Annonsen saknar en giltig e-postadress.' };
    }
    const finalLetter = coverLetter || profile.letter || '';
    const subject = `Ansökan: ${job?.headline || 'Ledig tjänst'}${profile.name ? ` - ${profile.name}` : ''}`;
    const emlBuf = createApplicationEmlBuffer({
      to,
      subject,
      body: finalLetter,
      attachmentPath: cv.filePath,
      attachmentName: cv.name
    });
    const safeSlug = String(job?.employer?.name || 'ansokan')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .slice(0, 32);
    const emlPath = path.join(os.tmpdir(), `Platssok_${safeSlug}_${Date.now()}.eml`);
    fs.writeFileSync(emlPath, emlBuf);

    const openErr = await shell.openPath(emlPath);
    let appliedJobs = null;
    if (recordApplied && job?.id) {
      storage.upsertAppliedJob({
        jobId: job.id,
        headline: job.headline || 'Jobbannons',
        employer: job.employer?.name || '',
        municipality: job.workplace_address?.municipality || '',
        url: `mailto:${to}`,
        appliedAt: new Date().toISOString(),
        status: 'submitted',
        statusLabel: 'E-postutkast öppnat (.eml)',
        cvProfileName: resolvedCv.name || 'Standard-CV',
        contacts: extractRecruiterContacts(job),
        jobDescription: String(job?.description?.text || job?.description?.text_formatted || '').slice(0, 2200),
        errorReason: '',
        steps: [`Skapade .eml-utkast till ${to} med bifogat CV (${cv.name})`],
        coverLetter: finalLetter
      });
      appliedJobs = storage.loadAppliedJobs();
    }
    if (openErr) {
      return {
        ok: false,
        error: `Kunde inte öppna e-postprogram automatiskt (${openErr}). Använd "Öppna i Gmail" eller öppna filen manuellt.`,
        emlPath,
        appliedJobs
      };
    }
    return { ok: true, to, emlPath, cvName: cv.name, appliedJobs };
  });

  ipcMain.handle('email:open-gmail', async (_event, { job, coverLetter, recordApplied = true } = {}) => {
    const profile = storage.loadProfile();
    const to = String(job?._applyMeta?.email || job?.application_details?.email || '').trim();
    if (!to) {
      return { ok: false, error: 'Annonsen saknar en giltig e-postadress.' };
    }
    const finalLetter = coverLetter || profile.letter || '';
    const subject = `Ansökan: ${job?.headline || 'Ledig tjänst'}${profile.name ? ` - ${profile.name}` : ''}`;
    const gmailUrl = buildGmailComposeUrl({ to, subject, body: finalLetter });
    await shell.openExternal(gmailUrl);

    let appliedJobs = null;
    if (recordApplied && job?.id) {
      storage.upsertAppliedJob({
        jobId: job.id,
        headline: job.headline || 'Jobbannons',
        employer: job.employer?.name || '',
        municipality: job.workplace_address?.municipality || '',
        url: `mailto:${to}`,
        appliedAt: new Date().toISOString(),
        status: 'submitted',
        statusLabel: 'Gmail-utkast öppnat',
        contacts: extractRecruiterContacts(job),
        jobDescription: String(job?.description?.text || job?.description?.text_formatted || '').slice(0, 2200),
        errorReason: '',
        steps: [`Öppnade förifyllt Gmail-utkast till ${to}`],
        coverLetter: finalLetter
      });
      appliedJobs = storage.loadAppliedJobs();
    }
    return { ok: true, to, gmailUrl, appliedJobs };
  });

  // Blacklist, Hidden Jobs & Saved Search Presets
  ipcMain.handle('jobs:hide', (_event, jobId) => {
    return { ok: true, settings: storage.hideJob(jobId) };
  });

  ipcMain.handle('jobs:unhide', (_event, jobId) => {
    if (!jobId || jobId === '*') {
      return { ok: true, settings: storage.saveSettings({ hiddenJobIds: [] }) };
    }
    return { ok: true, settings: storage.unhideJob(jobId) };
  });

  ipcMain.handle('jobs:block-employer', (_event, employerName) => {
    return { ok: true, settings: storage.blockEmployer(employerName) };
  });

  ipcMain.handle('jobs:unblock-employer', (_event, employerName) => {
    return { ok: true, settings: storage.unblockEmployer(employerName) };
  });

  ipcMain.handle('presets:save', (_event, preset) => {
    return { ok: true, settings: storage.saveSearchPreset(preset) };
  });

  ipcMain.handle('presets:delete', (_event, presetId) => {
    return { ok: true, settings: storage.deleteSearchPreset(presetId) };
  });

  // Saved Jobs Shortlist (Bookmarks) & External Job URL Import
  const annotateJobForProfile = (job, profile) => {
    if (!job) return job;
    const matched = storage.resolveCvProfileForJob(profile, job, '');
    return {
      ...job,
      _matchedCv: { id: matched.id, name: matched.name, matchMode: matched.matchMode },
      _highlights: extractJobHighlights(job),
      _contacts: extractRecruiterContacts(job)
    };
  };

  ipcMain.handle('bookmarks:save', (_event, job) => {
    const profile = storage.loadProfile();
    const enriched = annotateJobForProfile(job, profile);
    return { ok: true, settings: storage.saveBookmarkJob(enriched) };
  });

  ipcMain.handle('bookmarks:remove', (_event, jobId) => {
    return { ok: true, settings: storage.removeBookmarkJob(jobId) };
  });

  ipcMain.handle('external:fetch-job', async (_event, url) => {
    const profile = storage.loadProfile();
    const res = await fetchExternalJobFromUrl(url);
    return {
      ...res,
      job: res.job ? annotateJobForProfile(res.job, profile) : null
    };
  });

  ipcMain.handle('external:build-manual-job', (_event, fields = {}) => {
    const profile = storage.loadProfile();
    const job = buildExternalJobObject(fields);
    return { ok: true, job: annotateJobForProfile(job, profile) };
  });

  ipcMain.handle('email:open-followup', async (_event, { jobId, to, subject, body, mode = 'gmail' } = {}) => {
    const recipient = String(to || '').trim();
    const subj = String(subject || 'Uppföljning av min ansökan').trim();
    const text = String(body || '').trim();
    if (mode === 'eml') {
      const emlBuf = createApplicationEmlBuffer({ to: recipient, subject: subj, body: text });
      const emlPath = path.join(os.tmpdir(), `Platssok_Followup_${Date.now()}.eml`);
      fs.writeFileSync(emlPath, emlBuf);
      const openErr = await shell.openPath(emlPath);
      if (openErr) {
        return { ok: false, error: `Kunde inte öppna e-postklienten (${openErr}). Använd Gmail eller kopiera texten.` };
      }
    } else {
      const gmailUrl = buildGmailComposeUrl({ to: recipient, subject: subj, body: text });
      await shell.openExternal(gmailUrl);
    }
    let appliedJobs = null;
    if (jobId) {
      const list = storage.loadAppliedJobs();
      const existing = list.find((x) => String(x.jobId) === String(jobId));
      const today = new Date().toISOString().slice(0, 10);
      const noteStamp = `Uppföljningsmejl skickat ${today}`;
      const nextNote = existing?.notes
        ? existing.notes.includes(noteStamp)
          ? existing.notes
          : `${existing.notes} | ${noteStamp}`
        : noteStamp;
      appliedJobs = storage.updateAppliedJobMeta(jobId, { notes: nextNote });
    }
    return { ok: true, appliedJobs };
  });

  // Backup Export / Import (omits secrets by default for safety; includes uploaded CV PDF)
  ipcMain.handle('backup:export', async (_event, { includeSecrets = false, includeCvPdf = true } = {}) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Exportera PlatsSök AI-backup',
      defaultPath: `platssok-backup-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON Backup', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    const payload = storage.exportBackup({ includeSecrets: !!includeSecrets, includeCvPdf: includeCvPdf !== false });
    fs.writeFileSync(res.filePath, JSON.stringify(payload, null, 2), 'utf8');
    return { canceled: false, filePath: res.filePath, includesSecrets: !!includeSecrets };
  });

  ipcMain.handle('backup:import', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Importera PlatsSök AI-backup',
      properties: ['openFile'],
      filters: [{ name: 'JSON Backup', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePaths?.length) return { canceled: true };
    const parsed = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8'));
    const restored = storage.importBackup(parsed);
    const cv = storage.ensureCvPdf(restored.profile);
    return { canceled: false, ...restored, cv, cvProfiles: storage.listCvProfiles(restored.profile) };
  });

  // Arbetsförmedlingen JobTech API
  ipcMain.handle('jobs:occupation-fields', async () => {
    return fetchOccupationFields();
  });

  ipcMain.handle('jobs:search', async (_event, opts = {}) => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const homeCoords = await ensureHomeCoords(profile, settings);

    const requestedRadius = Number(opts.radiusKm) || 0;
    let radiusWarning = '';
    const searchOpts = { ...opts, homeCoords };
    if (requestedRadius > 0) {
      if (homeCoords) {
        searchOpts.position = { lat: homeCoords.lat, lon: homeCoords.lon };
        searchOpts.radiusKm = requestedRadius;
      } else {
        searchOpts.radiusKm = 0;
        radiusWarning = 'Ange din stad eller ditt postnummer i Inställningar för att använda GPS-radie.';
      }
    }

    const { hits, rawFetchedCount, totalAds, totalVacancies } = await searchJobs(searchOpts);
    const visibleHits = opts.includeHidden
      ? hits
      : hits.filter((j) => !storage.isJobBlockedOrHidden(j, settings));
    const hiddenOutCount = hits.length - visibleHits.length;

    const realisticOnly = opts.realisticOnly !== false;
    const realistic = realisticOnly
      ? visibleHits.filter((j) => isJobRealisticForProfile(j, profile, settings))
      : visibleHits;

    await enrichJobsWithCommute(realistic, homeCoords, { hasLicense: hasDriversLicense(profile) });

    const maxCommuteMin = Number(opts.maxCommuteMin) || 0;
    let filtered = realistic;
    let commuteOutCount = 0;
    if (maxCommuteMin > 0 && homeCoords) {
      filtered = realistic.filter((j) => {
        if (j.remote_work) return true;
        if (!j._commute || typeof j._commute.primaryMin !== 'number') return true;
        return j._commute.primaryMin <= maxCommuteMin;
      });
      commuteOutCount = realistic.length - filtered.length;
    }

    const enrichedFiltered = filtered.map((j) => annotateJobForProfile(j, profile));

    return {
      jobs: enrichedFiltered,
      rawCount: hits.length,
      rawFetchedCount: rawFetchedCount ?? hits.length,
      hiddenOutCount,
      filteredOutCount: visibleHits.length - realistic.length,
      commuteOutCount,
      totalAds,
      totalVacancies,
      homeCoords,
      radiusWarning
    };
  });

  ipcMain.handle('commute:resrobot-trip', async (_event, { destLat, destLon } = {}) => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const homeCoords = await ensureHomeCoords(profile, settings);
    return fetchResRobotTransitTrip(
      homeCoords,
      { lat: Number(destLat), lon: Number(destLon) },
      profile.trafiklabApiKey
    );
  });

  ipcMain.handle('jobs:score-batch', async (_event, jobs = []) => {
    const profile = storage.loadProfile();
    return scoreBatchJobsWithAI(jobs, profile);
  });

  ipcMain.handle('radar:scan', async (_event, { scoreWithAi = true } = {}) => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const appliedIds = new Set(storage.loadAppliedJobs().map((x) => x.jobId));
    const seenSet = new Set(settings.seenRadarJobIds || []);
    const homeCoords = await ensureHomeCoords(profile, settings);

    const presets =
      Array.isArray(settings.savedSearches) && settings.savedSearches.length > 0
        ? settings.savedSearches.slice(0, 5)
        : [
            {
              id: 'default',
              name: 'Standard',
              q: settings.autoConfig?.q || '',
              regions: settings.autoConfig?.region ? [settings.autoConfig.region] : [DEFAULT_REGION_ID],
              radiusKm: Number(settings.autoConfig?.radiusKm) || 0,
              categories: settings.autoConfig?.cat ? [settings.autoConfig.cat] : [],
              remote: false
            }
          ];

    const batches = await Promise.all(
      presets.map((p) => {
        const radiusKm = Number(p.radiusKm) || 0;
        return searchJobs({
          q: p.q || '',
          regions: radiusKm > 0 && homeCoords ? [] : Array.isArray(p.regions) ? p.regions : [],
          categories: Array.isArray(p.categories) ? p.categories : [],
          remote: !!p.remote,
          position: radiusKm > 0 && homeCoords ? { lat: homeCoords.lat, lon: homeCoords.lon } : null,
          radiusKm: radiusKm > 0 && homeCoords ? radiusKm : 0,
          homeCoords,
          published: '1',
          limit: 60
        })
          .then((r) =>
            r.hits.map((h) => ({
              ...h,
              _radarSource: p.name || 'Standard',
              _radarMaxCommute: Number(p.maxCommuteMin) || 0
            }))
          )
          .catch(() => []);
      })
    );

    const merged = deduplicateJobs(batches.flat());
    const eligible = merged.filter(
      (j) =>
        !appliedIds.has(j.id) &&
        !storage.isJobBlockedOrHidden(j, settings) &&
        isJobRealisticForProfile(j, profile, settings)
    );

    const annotatedRaw = eligible
      .map((j) => ({
        ...j,
        _isNewRadar: !seenSet.has(j.id)
      }))
      .sort((a, b) => {
        if (a._isNewRadar !== b._isNewRadar) return a._isNewRadar ? -1 : 1;
        return new Date(b.publication_date || 0) - new Date(a.publication_date || 0);
      })
      .slice(0, 60);

    await enrichJobsWithCommute(annotatedRaw, homeCoords, { hasLicense: hasDriversLicense(profile) });

    // Respect each saved search preset's maxCommuteMin filter
    const annotated = annotatedRaw
      .filter((j) => {
        const cap = Number(j._radarMaxCommute) || 0;
        if (!cap || j.remote_work) return true;
        if (!j._commute || typeof j._commute.primaryMin !== 'number') return true;
        return j._commute.primaryMin <= cap;
      })
      .slice(0, 50);

    let aiModel = null;
    if (scoreWithAi && cleanApiKey(profile.apiKey) && annotated.length > 0) {
      const toScore = annotated.slice(0, 15);
      try {
        const scored = await scoreBatchJobsWithAI(toScore, profile);
        aiModel = scored.model;
        const scoreList = Array.isArray(scored?.scores)
          ? scored.scores
          : scored?.scores instanceof Map
            ? Array.from(scored.scores.entries()).map(([id, val]) => ({ id, ...val }))
            : [];
        const scoreMap = new Map(scoreList.map((s) => [String(s.id), s]));
        for (const job of annotated) {
          const s = scoreMap.get(String(job.id));
          if (s) {
            job._aiScore = s.score;
            job._aiReason = s.reason;
          }
        }
      } catch {
        // Non-fatal: radar still displays fresh 24h jobs even if Gemini is rate-limited
      }
    }

    const scannedAt = new Date().toISOString();
    const updatedSettings = storage.saveSettings({ lastRadarScanAt: scannedAt });
    const newCount = annotated.filter((j) => j._isNewRadar).length;
    const enrichedRadar = annotated.map((j) => annotateJobForProfile(j, profile));

    return {
      jobs: enrichedRadar,
      newCount,
      totalScanned: merged.length,
      presetCount: presets.length,
      scannedAt,
      model: aiModel,
      homeCoords,
      settings: updatedSettings
    };
  });

  ipcMain.handle('radar:mark-seen', (_event, jobIds = []) => {
    return { ok: true, settings: storage.markRadarJobsSeen(jobIds) };
  });

  // Gemini AI
  ipcMain.handle('gemini:test', async (_event, apiKeyOverride) => {
    const profile = storage.loadProfile();
    const key = cleanApiKey(apiKeyOverride || profile.apiKey);
    return testGeminiConnection(key);
  });

  ipcMain.handle('gemini:tailor-letter', async (_event, payload) => {
    const job = payload && payload.job ? payload.job : payload;
    const cvProfileId = payload && payload.cvProfileId ? payload.cvProfileId : '';
    const customAngle = payload && payload.customAngle ? payload.customAngle : '';
    const tweak = payload && payload.tweak ? payload.tweak : '';
    const profile = storage.loadProfile();
    const recentApplied = storage.loadAppliedJobs();
    const cvProfile = storage.resolveCvProfileForJob(profile, job, cvProfileId);
    const out = await generateTailoredCoverLetter(job, profile, recentApplied, {
      cvProfile,
      customAngle,
      tweak
    });
    return {
      ...out,
      cvProfileUsed: {
        id: cvProfile.id,
        name: cvProfile.name,
        matchMode: cvProfile.matchMode
      }
    };
  });

  ipcMain.handle('gemini:analyze-match', async (_event, { job, cvProfileId = '' } = {}) => {
    const profile = storage.loadProfile();
    const cvProfile = storage.resolveCvProfileForJob(profile, job, cvProfileId);
    return analyzeJobMatchWithAI(job, profile, { cvProfile });
  });

  ipcMain.handle('gemini:followup-email', async (_event, jobId) => {
    const profile = storage.loadProfile();
    const item = storage.loadAppliedJobs().find((x) => String(x.jobId) === String(jobId));
    if (!item) throw new Error('Hittade inte ansökan i historiken.');
    return generateFollowUpEmailWithAI(item, profile);
  });

  ipcMain.handle('gemini:interview-prep', async (_event, { jobId, forceRegenerate = false } = {}) => {
    const profile = storage.loadProfile();
    const list = storage.loadAppliedJobs();
    const item = list.find((x) => String(x.jobId) === String(jobId));
    if (!item) {
      throw new Error('Hittade inte ansökan i historiken.');
    }
    if (item.interviewPrep && !forceRegenerate) {
      return { prepText: item.interviewPrep, model: 'cached', cached: true, appliedJobs: list };
    }
    const { prepText, model } = await generateInterviewPrepWithAI(item, profile);
    const updated = storage.updateAppliedJobMeta(jobId, { interviewPrep: prepText });
    return { prepText, model, cached: false, appliedJobs: updated };
  });

  ipcMain.handle('gemini:rank-jobs', async (_event, { q = '', region = '', radiusKm = 0, published = 'all', includeApplied = false } = {}) => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const appliedIds = new Set(storage.loadAppliedJobs().map((x) => String(x.jobId)));
    const homeCoords = await ensureHomeCoords(profile, settings);
    const useRadius = Number(radiusKm) > 0 && homeCoords;
    const { hits } = await searchJobs({
      q,
      regions: useRadius ? [] : region ? [region] : [],
      position: useRadius ? { lat: homeCoords.lat, lon: homeCoords.lon } : null,
      radiusKm: useRadius ? Number(radiusKm) : 0,
      homeCoords,
      published,
      limit: 60
    });
    const realistic = hits
      .filter(
        (j) =>
          (includeApplied || !appliedIds.has(String(j.id))) &&
          !storage.isJobBlockedOrHidden(j, settings) &&
          isJobRealisticForProfile(j, profile, settings)
      )
      .slice(0, 25);
    if (!realistic.length) {
      return { matches: [], model: getCachedModel(), scanned: 0 };
    }
    await enrichJobsWithCommute(realistic, homeCoords, { hasLicense: hasDriversLicense(profile) });
    const { ranked, model } = await rankJobsWithAI(realistic, profile);
    const matches = ranked
      .map((r) => {
        const job = realistic.find((j) => String(j.id) === String(r.id));
        return job ? { job, score: r.score || 85, reason: r.reason || '' } : null;
      })
      .filter(Boolean);
    return { matches, model, scanned: realistic.length };
  });

  const buildTrainingOverview = () => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const appliedJobs = storage.loadAppliedJobs();
    return {
      readiness: computeAtsReadiness(profile),
      historyQuestions: harvestUnansweredFromHistory(
        appliedJobs,
        profile,
        settings.dismissedTrainingQuestions || []
      ),
      qaAudit: detectCustomQAConflicts(profile.customQA || []),
      scannedTotal: (settings.trainingScannedJobIds || []).length,
      dismissedCount: (settings.dismissedTrainingQuestions || []).length
    };
  };

  ipcMain.handle('training:overview', () => buildTrainingOverview());

  ipcMain.handle('training:dismiss', (_event, question) => {
    const settings = storage.dismissTrainingQuestion(question);
    return { ok: true, settings, overview: buildTrainingOverview() };
  });

  ipcMain.handle('training:reset-history', () => {
    const settings = storage.resetTrainingHistory();
    return { ok: true, settings, overview: buildTrainingOverview() };
  });

  ipcMain.handle('training:cancel', async () => {
    const stopped = await autoEngine.cancelActiveRun();
    return { stopped };
  });

  ipcMain.handle('gemini:scan-training', async (_event, { regions = [], mode = 'broad', scope = 'region' } = {}) => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const dismissed = settings.dismissedTrainingQuestions || [];
    const seenScanned = new Set((settings.trainingScannedJobIds || []).map(String));

    const sendProgress = (msg) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('training:progress', { message: msg });
      }
    };

    const effectiveRegions = scope === 'sweden' ? [] : Array.isArray(regions) ? regions : [];
    const pageCount = mode === 'broad' ? 5 : mode === 'deep' ? 3 : 2;
    let startOffset = Number(settings.trainingNextOffset) || 0;
    if (startOffset >= 1500) startOffset = 0;

    sendProgress(`Hämtar upp till ${pageCount * 100} nya annonser från Arbetsförmedlingen...`);
    const offsets = Array.from({ length: pageCount }, (_, i) => startOffset + i * 100);
    const pages = await Promise.all(
      offsets.map((offset) =>
        searchJobs({ regions: effectiveRegions, limit: 100, offset }).catch(() => ({ hits: [] }))
      )
    );
    let combinedHits = deduplicateJobs(pages.flatMap((p) => p.hits || []));

    // If advancing offset hit the end of regional ads, wrap back to offset 0 (and mix in multi-branch Sweden ads for broad mode)
    let nextOffset = startOffset + pageCount * 100;
    if (combinedHits.length < 40 && startOffset > 0) {
      startOffset = 0;
      nextOffset = pageCount * 100;
      const freshPages = await Promise.all(
        [0, 100, 200].slice(0, pageCount).map((offset) =>
          searchJobs({ regions: effectiveRegions, limit: 100, offset }).catch(() => ({ hits: [] }))
        )
      );
      combinedHits = deduplicateJobs([...combinedHits, ...freshPages.flatMap((p) => p.hits || [])]);
    }
    if (mode === 'broad' && combinedHits.length < 250 && effectiveRegions.length > 0) {
      // Supplement with nationwide entry-level retail/service/warehouse ads for broader question diversity
      const extraQueries = ['butik', 'kundservice', 'lager', 'restaurang'];
      const extraPages = await Promise.all(
        extraQueries.map((q) => searchJobs({ q, regions: [], limit: 60, offset: 0 }).catch(() => ({ hits: [] })))
      );
      combinedHits = deduplicateJobs([...combinedHits, ...extraPages.flatMap((p) => p.hits || [])]);
    }

    const realisticAll = combinedHits.filter((j) => isJobRealisticForProfile(j, profile, settings));
    const unseenRealistic = realisticAll.filter((j) => !seenScanned.has(String(j.id)));
    const adsForScan = unseenRealistic.length >= 25 ? unseenRealistic : realisticAll;

    // Persist scanned IDs & next offset so repeated scans discover fresh jobs
    const updatedSeen = [...new Set([...adsForScan.map((j) => String(j.id)), ...seenScanned])].slice(0, 2500);
    storage.saveSettings({
      trainingScannedJobIds: updatedSeen,
      trainingNextOffset: combinedHits.length < pageCount * 60 ? 0 : nextOffset
    });

    // Optional read-only Live ATS Form Crawler in 'deep' mode
    let liveQuestions = [];
    let crawledForms = 0;
    let formsWithQuestions = 0;
    if (mode === 'deep') {
      sendProgress('Startar lässkyddad ATS-formulärskanner (öppnar riktiga formulär utan att skicka något)...');
      const crawlRes = await autoEngine.crawlFormQuestions(adsForScan, {
        maxForms: 12,
        onProgress: ({ current, total, employer, foundCount }) => {
          sendProgress(`Skannar riktigt ATS-formulär ${current}/${total} (${employer}) — ${foundCount} unika frågor hittade...`);
        }
      });
      crawledForms = crawlRes.crawledCount || 0;
      formsWithQuestions = crawlRes.formsFound || 0;
      liveQuestions = (crawlRes.questions || []).map((q) => ({
        question: q.question,
        category: categorizeQuestionText(q.question),
        suggestedAnswer: q.options?.length ? q.options[0] : '',
        quickOptions: q.options?.length ? q.options : ['Ja', 'Nej'],
        jobSpecific: /boende|ort|stad|butik|varuhus/i.test(q.question),
        source: 'live-form',
        count: q.count || 1,
        sampleEmployer: q.sampleEmployer || ''
      }));
    }

    sendProgress(`Analyserar ${adsForScan.length} annonser med Gemini AI för saknade kontrollfrågor...`);
    const targetCount = mode === 'broad' ? 26 : mode === 'deep' ? 18 : 16;
    const { questions: aiQuestions, model } = await scanMissingQuestionsWithAI(adsForScan, profile, {
      targetCount,
      dismissed,
      liveQuestions
    });

    // Merge live-form questions FIRST, then Gemini ad-scan questions, filtering out already-saved & dismissed
    const norm = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/[?!.:,;()*"'–—-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const skipNorms = new Set([
      ...(profile.customQA || []).map((x) => norm(x.q)),
      ...dismissed.map(norm)
    ]);
    const mergedQuestions = [];
    for (const q of [...liveQuestions, ...(aiQuestions || [])]) {
      const k = norm(q.question);
      if (!k || skipNorms.has(k)) continue;
      skipNorms.add(k);
      mergedQuestions.push(q);
    }

    return {
      questions: mergedQuestions,
      model,
      mode,
      scannedCount: adsForScan.length,
      freshCount: unseenRealistic.length,
      crawledForms,
      formsWithQuestions,
      liveQuestionCount: liveQuestions.length,
      overview: buildTrainingOverview()
    };
  });

  // Built-in Playwright Auto-Apply Bot Engine
  ipcMain.handle('bot:status', () => {
    const browser = detectBrowserEngine();
    return {
      ok: browser.available,
      version: ENGINE_VERSION,
      running: autoEngine.isRunning(),
      browser
    };
  });

  ipcMain.handle('bot:install-browser', async () => {
    await installPlaywrightChromium();
    return { ok: true, browser: detectBrowserEngine() };
  });

  ipcMain.handle('bot:cancel', async () => {
    const stopped = await autoEngine.cancelActiveRun();
    return { stopped };
  });

  ipcMain.handle('bot:session-status', () => {
    return autoEngine.getSessionStatus();
  });

  ipcMain.handle('bot:open-login-session', async (_event, { url, label } = {}) => {
    const res = await autoEngine.openLoginSession({ url, label });
    if (res.savedAt) {
      storage.saveSettings({ atsSessionsSavedAt: res.savedAt });
    }
    return res;
  });

  ipcMain.handle('bot:clear-sessions', () => {
    const res = autoEngine.clearSavedSessions();
    storage.saveSettings({ atsSessionsSavedAt: null });
    return res;
  });

  // Auto-Updater (GitHub Releases)
  ipcMain.handle('updater:state', () => appUpdater.getState());
  ipcMain.handle('updater:check', () => appUpdater.checkForUpdates({ manual: true }));
  ipcMain.handle('updater:install', () => {
    isQuitting = true;
    return appUpdater.quitAndInstall();
  });

  // Diagnostic Issue Forwarding (Antigravity Inbox)
  ipcMain.handle('issues:status', () => {
    const settings = storage.loadSettings();
    return {
      inboxDir: issueReporter.inboxDir,
      pendingDir: issueReporter.pendingDir,
      pendingCount: issueReporter.listPending().length,
      autoReportIssues: settings.autoReportIssues !== false
    };
  });

  ipcMain.handle('issues:open-folder', async () => {
    issueReporter.ensureDirs();
    await shell.openPath(issueReporter.pendingDir);
    return { ok: true };
  });

  ipcMain.handle('issues:report-job', (_event, jobId) => {
    const list = storage.loadAppliedJobs();
    const item = list.find((x) => x.jobId === jobId);
    if (!item) {
      return { ok: false, error: 'Hittade inte ansökan i historiken.' };
    }
    const saved = issueReporter.saveReport({
      appVersion: app.getVersion() || '4.0.0',
      engineVersion: ENGINE_VERSION,
      job: {
        jobId: item.jobId,
        headline: item.headline,
        employer: item.employer,
        municipality: item.municipality || '',
        url: item.url
      },
      result: {
        status: item.status,
        statusLabel: item.statusLabel,
        errorReason: item.errorReason,
        steps: item.steps || [],
        unansweredQuestions: item.unansweredQuestions || [],
        formSnapshot: item.formSnapshot || []
      },
      screenshotPath: item.screenshotPath || ''
    });
    storage.upsertAppliedJob({
      ...item,
      issueReportPath: saved.jsonPath
    });
    return {
      ok: true,
      ...saved,
      appliedJobs: storage.loadAppliedJobs()
    };
  });

  ipcMain.handle('bot:apply-single', async (_event, { job, coverLetter, cvProfileId = '', forceHeadless, forceShowBrowser, handover } = {}) => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const resolvedCv = storage.resolveCvProfileForJob(profile, job, cvProfileId);

    const nameParts = String(profile.name || 'Kandidat').trim().split(/\s+/);
    const firstName = nameParts[0] || 'Kandidat';
    const lastName = nameParts.slice(1).join(' ') || '';

    const applyUrl =
      job?._applyMeta?.url ||
      job?.application_details?.url ||
      job?.webpage_url ||
      (job?.id ? `https://arbetsformedlingen.se/platsbanken/annonser/${job.id}` : '');

    const isHandover = Boolean(handover);
    const showBrowser = isHandover
      ? true
      : forceHeadless
        ? false
        : forceShowBrowser
          ? true
          : !!settings.showBrowser;

    const finalLetter = coverLetter || resolvedCv.letter || profile.letter || '';
    const contactLine = [profile.city, profile.phone, profile.email].filter(Boolean).join('  •  ');
    const todaySv = new Date().toLocaleDateString('sv-SE', { year: 'numeric', month: 'long', day: 'numeric' });
    const subjectLine = [job?.headline, job?.employer?.name].filter(Boolean).join(' — ');
    const letterPdfBase64 = createFormattedPdfBase64(finalLetter, {
      header: {
        applicantName: profile.name || '',
        contactLine,
        date: todaySv,
        subject: subjectLine ? `Ansökan: ${subjectLine}` : 'Personligt brev'
      }
    });

    const payload = {
      url: applyUrl,
      jobTitle: job?.headline || '',
      employer: job?.employer?.name || '',
      firstName,
      lastName,
      fullName: profile.name || '',
      applicantEmail: profile.email || '',
      phone: profile.phone || '',
      city: profile.city || '',
      postalCode: profile.postalCode || '',
      address: profile.address || '',
      profileLink: profile.link || '',
      coverLetter: finalLetter,
      cvPdfPath: resolvedCv.cvFilePath,
      cvFileName: resolvedCv.cvFileName,
      cvProfileLabel: resolvedCv.matchMode === 'auto' ? `${resolvedCv.name} (auto-matchad)` : resolvedCv.name,
      letterPdfBase64,
      autoSubmit: isHandover ? false : !!settings.autoSubmit,
      handover: isHandover,
      headless: !showBrowser,
      facts: {
        salutation: profile.salutation,
        source: profile.source,
        visibility: profile.visibility,
        age: profile.age,
        license: profile.license,
        forklift: profile.forklift,
        workPermit: profile.workPermit,
        salary: profile.salary,
        startDate: profile.startDate
      },
      axfoodEmail: profile.axfoodEmail || '',
      axfoodPassword: profile.axfoodPassword || '',
      axfoodQuestionnaire: {
        workedInAxfoodBefore: profile.axfoodWorkedBefore || 'Nej',
        workingInAxfoodNow: profile.axfoodWorkingNow || 'Nej',
        personalIdCountry: profile.personalIdCountry || 'Sverige',
        personalIdType: profile.personalIdType || 'Personnummer',
        personalNumber: profile.personalNumber || '',
        over16And9thGrade: 'Ja',
        earlyMorningFrom06: profile.shiftEarlyMorning || 'Ja',
        daytime: profile.shiftDaytime || 'Ja',
        evenings: profile.shiftEvening || 'Ja',
        weekends: profile.shiftWeekend || 'Ja',
        salesAndServiceExperience: profile.salesServiceExp || '3-Längre än 1 år',
        groceryExperience: profile.groceryExp || '1-Ingen erfarenhet'
      },
      customQA: profile.customQA || [],
      solveQuestionsWithAI: (questions) =>
        solveFormQuestionsWithAI(
          questions,
          {
            jobTitle: job?.headline || '',
            employer: job?.employer?.name || '',
            jobCity: job?.workplace_address?.municipality || job?.workplace_address?.region || ''
          },
          {
            ...profile,
            cvSummary: resolvedCv.cvSummary || profile.cvSummary,
            letter: resolvedCv.letter || profile.letter
          }
        )
    };

    const result = await autoEngine.run(payload, {
      onStep: (step, allSteps) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('bot:step', {
            jobId: job?.id || '',
            step,
            steps: allSteps
          });
        }
      }
    });

    const ok = !!(result.submitted || result.confirmed);
    const status = result.confirmed
      ? 'confirmed'
      : ok
        ? 'submitted'
        : result.requiresManual || result.handoverCompleted
          ? 'manual'
          : 'failed';

    let issueReport = null;
    if (
      settings.autoReportIssues !== false &&
      shouldAutoReportFailure({
        status,
        requiresManual: result.requiresManual,
        cancelled: result.cancelled,
        handoverCompleted: result.handoverCompleted
      })
    ) {
      try {
        issueReport = issueReporter.saveReport({
          appVersion: app.getVersion() || '4.0.0',
          engineVersion: ENGINE_VERSION,
          job: {
            jobId: job?.id || `job-${Date.now()}`,
            headline: job?.headline || 'Jobbannons',
            employer: job?.employer?.name || '',
            municipality: job?.workplace_address?.municipality || '',
            url: applyUrl
          },
          result: {
            status,
            statusLabel: result.statusLabel,
            errorReason: result.error || 'Boten kunde inte slutföra ansökan.',
            steps: result.steps || [],
            unansweredQuestions: result.unansweredQuestions || [],
            formSnapshot: result.formSnapshot || []
          },
          screenshotBase64: result.screenshotBase64 || ''
        });
      } catch {}
    }

    const jobDescSnippet = String(job?.description?.text || job?.description?.text_formatted || '').slice(0, 2200);
    const record = storage.upsertAppliedJob({
      jobId: job?.id || `job-${Date.now()}`,
      headline: job?.headline || 'Jobbannons',
      employer: job?.employer?.name || '',
      municipality: job?.workplace_address?.municipality || '',
      url: applyUrl,
      appliedAt: new Date().toISOString(),
      status,
      statusLabel: result.statusLabel,
      pendingTest: !!result.pendingTest,
      pendingTestUrl: result.pendingTestUrl || '',
      cvProfileName: resolvedCv.name || 'Standard-CV',
      contacts: extractRecruiterContacts(job),
      jobDescription: jobDescSnippet,
      errorReason: ok || result.handoverCompleted ? '' : result.error || 'Boten kunde inte slutföra ansökan.',
      steps: result.steps || [],
      screenshotBase64: result.screenshotBase64 || '',
      unansweredQuestions: result.unansweredQuestions || [],
      formSnapshot: result.formSnapshot || [],
      issueReportPath: issueReport?.jsonPath || '',
      coverLetter: finalLetter
    });

    return {
      ok,
      status,
      statusLabel: result.statusLabel,
      pendingTest: !!result.pendingTest,
      errorReason: record.errorReason,
      requiresManual: !!result.requiresManual,
      handoverCompleted: !!result.handoverCompleted,
      issueReport,
      record,
      appliedJobs: storage.loadAppliedJobs()
    };
  });
}

app.on('second-instance', () => {
  showAndFocusWindow();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (tray) {
    tray.destroy();
    tray = null;
  }
});

app.whenReady().then(() => {
  storage = new DesktopStorage(app.getPath('userData'), { safeStorage });
  const initSettings = storage.loadSettings();
  const inboxDir =
    initSettings.issueInboxDir ||
    resolveDefaultInboxDir({
      rootDir: ROOT_DIR,
      documentsDir: app.getPath('documents'),
      userDataDir: app.getPath('userData'),
      isPackaged: app.isPackaged
    });
  issueReporter = new IssueReporter(inboxDir);
  autoEngine = new AutoApplyEngine(storage.sessionFile);
  appUpdater = new AppUpdater({
    onStatusChange: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updater:status', status);
      }
    }
  });
  registerIpcHandlers();
  createWindow();
  syncSystemTrayAndLoginItem(initSettings);
  appUpdater.startPeriodicChecks();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', async () => {
  appUpdater?.stopPeriodicChecks();
  if (autoEngine?.isRunning()) {
    await autoEngine.cancelActiveRun().catch(() => {});
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
