// Secure Electron Preload Bridge (CommonJS, contextIsolation: true, sandbox: true)
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('platssokAPI', {
  // Bootstrap & Environment
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  setThemeOverlay: (theme) => ipcRenderer.invoke('app:set-theme-overlay', theme),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  notify: (title, body) => ipcRenderer.invoke('app:notify', { title, body }),

  // Storage: Profile, Settings, Applied History, CV PDFs, Backup
  loadState: () => ipcRenderer.invoke('storage:load-all'),
  saveProfile: (profile) => ipcRenderer.invoke('storage:save-profile', profile),
  saveSettings: (settings) => ipcRenderer.invoke('storage:save-settings', settings),
  updateAppliedJobMeta: (args) => ipcRenderer.invoke('storage:update-applied-meta', args),
  exportActivityCsv: (args) => ipcRenderer.invoke('applied:export-csv', args),
  deleteAppliedJob: (jobId) => ipcRenderer.invoke('storage:delete-applied', jobId),
  clearAppliedJobs: () => ipcRenderer.invoke('storage:clear-applied'),
  getScreenshot: (jobId) => ipcRenderer.invoke('storage:get-screenshot', jobId),

  uploadCvPdf: () => ipcRenderer.invoke('cv:upload-dialog'),
  openCvPdf: () => ipcRenderer.invoke('cv:open'),
  resetCvPdf: () => ipcRenderer.invoke('cv:reset'),
  revealCvInFolder: () => ipcRenderer.invoke('cv:reveal-folder'),
  extractCvText: (args) => ipcRenderer.invoke('cv:extract-text', args),

  // Multi-CV Profiles
  saveCvProfile: (entry) => ipcRenderer.invoke('cv:profiles-save', entry),
  uploadCvPdfForProfile: (profileId) => ipcRenderer.invoke('cv:profiles-upload-pdf', profileId),
  deleteCvProfile: (profileId) => ipcRenderer.invoke('cv:profiles-delete', profileId),
  setActiveCvProfile: (profileId) => ipcRenderer.invoke('cv:profiles-set-active', profileId),

  // Email-only Job Application & Follow-Up Helpers
  openEmailDraft: (args) => ipcRenderer.invoke('email:open-draft', args),
  openGmailDraft: (args) => ipcRenderer.invoke('email:open-gmail', args),
  openFollowUpEmail: (args) => ipcRenderer.invoke('email:open-followup', args),

  // Blacklist, Hidden Jobs, Saved Shortlist, External URL Import & Search Presets
  hideJob: (jobId) => ipcRenderer.invoke('jobs:hide', jobId),
  unhideJob: (jobId) => ipcRenderer.invoke('jobs:unhide', jobId),
  blockEmployer: (name) => ipcRenderer.invoke('jobs:block-employer', name),
  unblockEmployer: (name) => ipcRenderer.invoke('jobs:unblock-employer', name),
  saveBookmarkJob: (job) => ipcRenderer.invoke('bookmarks:save', job),
  removeBookmarkJob: (jobId) => ipcRenderer.invoke('bookmarks:remove', jobId),
  fetchExternalJob: (url) => ipcRenderer.invoke('external:fetch-job', url),
  buildManualExternalJob: (fields) => ipcRenderer.invoke('external:build-manual-job', fields),
  saveSearchPreset: (preset) => ipcRenderer.invoke('presets:save', preset),
  deleteSearchPreset: (presetId) => ipcRenderer.invoke('presets:delete', presetId),

  exportBackup: (opts) => ipcRenderer.invoke('backup:export', opts),
  importBackup: () => ipcRenderer.invoke('backup:import'),

  // Arbetsförmedlingen JobTech API, Commute & 24h Radar
  searchJobs: (opts) => ipcRenderer.invoke('jobs:search', opts),
  fetchResRobotTrip: (opts) => ipcRenderer.invoke('commute:resrobot-trip', opts),
  scoreBatchJobs: (jobs) => ipcRenderer.invoke('jobs:score-batch', jobs),
  scanRadar: (opts) => ipcRenderer.invoke('radar:scan', opts),
  markRadarSeen: (jobIds) => ipcRenderer.invoke('radar:mark-seen', jobIds),
  getOccupationFields: () => ipcRenderer.invoke('jobs:occupation-fields'),

  // Gemini AI & AI-Träning 2.0
  testGeminiKey: (apiKey) => ipcRenderer.invoke('gemini:test', apiKey),
  tailorCoverLetter: (job, cvProfileId = '', opts = {}) =>
    ipcRenderer.invoke('gemini:tailor-letter', { job, cvProfileId, customAngle: opts.customAngle || '', tweak: opts.tweak || '' }),
  analyzeJobMatch: (args) => ipcRenderer.invoke('gemini:analyze-match', args),
  generateFollowUpEmail: (jobId) => ipcRenderer.invoke('gemini:followup-email', jobId),
  generateInterviewPrep: (args) => ipcRenderer.invoke('gemini:interview-prep', args),
  runJobAgent: (opts) => ipcRenderer.invoke('gemini:rank-jobs', opts),
  scanTrainingQuestions: (opts) => ipcRenderer.invoke('gemini:scan-training', opts),
  getTrainingOverview: () => ipcRenderer.invoke('training:overview'),
  dismissTrainingQuestion: (question) => ipcRenderer.invoke('training:dismiss', question),
  resetTrainingHistory: () => ipcRenderer.invoke('training:reset-history'),
  cancelTrainingScan: () => ipcRenderer.invoke('training:cancel'),

  // Built-in Auto-Apply Bot Engine (Playwright) & Saved ATS Sessions
  getEngineStatus: () => ipcRenderer.invoke('bot:status'),
  installBrowser: () => ipcRenderer.invoke('bot:install-browser'),
  runSingleAutoApply: (args) => ipcRenderer.invoke('bot:apply-single', args),
  cancelAutoApply: () => ipcRenderer.invoke('bot:cancel'),
  getAtsSessionStatus: () => ipcRenderer.invoke('bot:session-status'),
  openAtsLoginSession: (args) => ipcRenderer.invoke('bot:open-login-session', args),
  clearAtsSessions: () => ipcRenderer.invoke('bot:clear-sessions'),

  // Auto-Updater (GitHub Releases)
  getUpdaterState: () => ipcRenderer.invoke('updater:state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),

  // Diagnostic Issue Forwarding (Antigravity Inbox)
  getIssueInboxStatus: () => ipcRenderer.invoke('issues:status'),
  reportIssueToAntigravity: (jobId) => ipcRenderer.invoke('issues:report-job', jobId),
  openIssueInboxFolder: () => ipcRenderer.invoke('issues:open-folder'),

  // Real-time Main -> Renderer Events
  onAutoApplyStep: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('bot:step', listener);
    return () => ipcRenderer.removeListener('bot:step', listener);
  },
  onUpdaterStatus: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('updater:status', listener);
    return () => ipcRenderer.removeListener('updater:status', listener);
  },
  onTrayScanRadar: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('tray:scan-radar', listener);
    return () => ipcRenderer.removeListener('tray:scan-radar', listener);
  },
  onTrainingProgress: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('training:progress', listener);
    return () => ipcRenderer.removeListener('training:progress', listener);
  }
});
