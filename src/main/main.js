// PlatsSök AI Desktop v4.0 — Electron Main Process
import { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Notification } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DesktopStorage } from './storage.js';
import { searchJobs, fetchOccupationFields, deduplicateJobs } from './jobtech-service.js';
import { isJobRealisticForProfile } from './cv-filter.js';
import {
  testGeminiConnection,
  generateTailoredCoverLetter,
  rankJobsWithAI,
  scanMissingQuestionsWithAI,
  solveFormQuestionsWithAI,
  getCachedModel,
  cleanApiKey
} from './gemini-service.js';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

let mainWindow = null;
let storage = null;
let autoEngine = null;
let appUpdater = null;
let issueReporter = null;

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

  // Open any external links in the user's real browser, never inside the desktop app window
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.loadFile(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'));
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
    return { profile, settings, appliedJobs, cv };
  });

  ipcMain.handle('storage:save-profile', (_event, profile) => {
    const saved = storage.saveProfile(profile);
    const cvMeta = storage.ensureCvPdf(saved);
    if (cvMeta.isDefault) {
      storage.regenerateDefaultCvPdf(saved);
    }
    return { profile: saved, cv: storage.ensureCvPdf(saved) };
  });

  ipcMain.handle('storage:save-settings', (_event, settings) => {
    return storage.saveSettings(settings);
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

  // CV PDF management
  ipcMain.handle('cv:upload-dialog', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Välj ditt CV (PDF)',
      properties: ['openFile'],
      filters: [{ name: 'PDF-dokument', extensions: ['pdf'] }]
    });
    if (res.canceled || !res.filePaths?.length) return { canceled: true };
    const src = res.filePaths[0];
    const cv = storage.saveUploadedCvPdf(src, path.basename(src));
    return { canceled: false, cv };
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

  // Backup Export / Import
  ipcMain.handle('backup:export', async () => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Exportera PlatsSök AI-backup',
      defaultPath: `platssok-backup-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON Backup', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    fs.writeFileSync(res.filePath, JSON.stringify(storage.exportBackup(), null, 2), 'utf8');
    return { canceled: false, filePath: res.filePath };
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
    return { canceled: false, ...restored, cv };
  });

  // Arbetsförmedlingen JobTech API
  ipcMain.handle('jobs:occupation-fields', async () => {
    return fetchOccupationFields();
  });

  ipcMain.handle('jobs:search', async (_event, opts = {}) => {
    const profile = storage.loadProfile();
    const { hits, totalAds, totalVacancies } = await searchJobs(opts);
    const realisticOnly = opts.realisticOnly !== false;
    const filtered = realisticOnly ? hits.filter((j) => isJobRealisticForProfile(j, profile)) : hits;
    return {
      jobs: filtered,
      rawCount: hits.length,
      filteredOutCount: hits.length - filtered.length,
      totalAds,
      totalVacancies
    };
  });

  // Gemini AI
  ipcMain.handle('gemini:test', async (_event, apiKeyOverride) => {
    const profile = storage.loadProfile();
    const key = cleanApiKey(apiKeyOverride || profile.apiKey);
    return testGeminiConnection(key);
  });

  ipcMain.handle('gemini:tailor-letter', async (_event, job) => {
    const profile = storage.loadProfile();
    return generateTailoredCoverLetter(job, profile);
  });

  ipcMain.handle('gemini:rank-jobs', async (_event, { q = '', region = '', published = 'all' } = {}) => {
    const profile = storage.loadProfile();
    const { hits } = await searchJobs({
      q,
      regions: region ? [region] : [],
      published,
      limit: 60
    });
    const realistic = hits.filter((j) => isJobRealisticForProfile(j, profile)).slice(0, 25);
    if (!realistic.length) {
      return { matches: [], model: getCachedModel(), scanned: 0 };
    }
    const { ranked, model } = await rankJobsWithAI(realistic, profile);
    const matches = ranked
      .map((r) => {
        const job = realistic.find((j) => j.id === r.id);
        return job ? { job, score: r.score || 85, reason: r.reason || '' } : null;
      })
      .filter(Boolean);
    return { matches, model, scanned: realistic.length };
  });

  ipcMain.handle('gemini:scan-training', async (_event, { regions = [] } = {}) => {
    const profile = storage.loadProfile();
    const [p1, p2] = await Promise.all([
      searchJobs({ regions, limit: 100, offset: 0 }),
      searchJobs({ regions, limit: 100, offset: 100 })
    ]);
    const allAds = deduplicateJobs([...p1.hits, ...p2.hits]).filter((j) =>
      isJobRealisticForProfile(j, profile)
    );
    const { questions, model } = await scanMissingQuestionsWithAI(allAds, profile);
    return { questions, model, scannedCount: allAds.length };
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

  // Auto-Updater (GitHub Releases)
  ipcMain.handle('updater:state', () => appUpdater.getState());
  ipcMain.handle('updater:check', () => appUpdater.checkForUpdates({ manual: true }));
  ipcMain.handle('updater:install', () => appUpdater.quitAndInstall());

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

  ipcMain.handle('bot:apply-single', async (_event, { job, coverLetter, forceHeadless, forceShowBrowser } = {}) => {
    const profile = storage.loadProfile();
    const settings = storage.loadSettings();
    const cv = storage.ensureCvPdf(profile);

    const nameParts = String(profile.name || 'Kandidat').trim().split(/\s+/);
    const firstName = nameParts[0] || 'Kandidat';
    const lastName = nameParts.slice(1).join(' ') || '';

    const applyUrl =
      job?._applyMeta?.url ||
      job?.application_details?.url ||
      job?.webpage_url ||
      (job?.id ? `https://arbetsformedlingen.se/platsbanken/annonser/${job.id}` : '');

    const showBrowser = forceHeadless
      ? false
      : forceShowBrowser
        ? true
        : !!settings.showBrowser;

    const finalLetter = coverLetter || profile.letter || '';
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
      cvPdfPath: cv.filePath,
      cvFileName: cv.name,
      letterPdfBase64: createFormattedPdfBase64(finalLetter),
      autoSubmit: !!settings.autoSubmit,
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
          profile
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
        : result.requiresManual
          ? 'manual'
          : 'failed';

    let issueReport = null;
    if (
      settings.autoReportIssues !== false &&
      shouldAutoReportFailure({
        status,
        requiresManual: result.requiresManual,
        cancelled: result.cancelled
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

    const record = storage.upsertAppliedJob({
      jobId: job?.id || `job-${Date.now()}`,
      headline: job?.headline || 'Jobbannons',
      employer: job?.employer?.name || '',
      municipality: job?.workplace_address?.municipality || '',
      url: applyUrl,
      appliedAt: new Date().toISOString(),
      status,
      statusLabel: result.statusLabel,
      errorReason: ok ? '' : result.error || 'Boten kunde inte slutföra ansökan.',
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
      errorReason: record.errorReason,
      requiresManual: !!result.requiresManual,
      issueReport,
      record,
      appliedJobs: storage.loadAppliedJobs()
    };
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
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
