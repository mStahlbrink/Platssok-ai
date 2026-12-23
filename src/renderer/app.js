// PlatsSök AI Desktop v4.7 — Renderer Controller
import { icon } from './icons.js';
import { DEFAULT_REGION_ID, REGIONS, DEFAULT_CATEGORIES } from './constants.js';

const api = window.platssokAPI;

const VIEW_LABELS = {
  search: 'Sök jobb',
  radar: 'Jobb-radar (24h)',
  agent: 'AI Matchning',
  batch: 'Auto-Ansökan',
  applied: 'Sökta jobb',
  settings: 'Profil & Inställningar'
};

const STAGE_OPTIONS = [
  { value: 'applied', label: 'Ansökt' },
  { value: 'test_pending', label: 'Test väntar' },
  { value: 'interview', label: 'Intervju' },
  { value: 'offer', label: 'Erbjudande' },
  { value: 'rejected', label: 'Avslag' }
];

const state = {
  activeView: 'search',
  activeSubtab: 'profile',
  categories: [...DEFAULT_CATEGORIES],
  profile: {},
  settings: {},
  cv: null,
  cvProfiles: [],
  appliedJobs: [],
  appliedFilter: 'all',
  appliedSearchQuery: '',
  selectedRegions: [DEFAULT_REGION_ID],
  selectedCategories: [],
  searchRadiusKm: 0,
  searchOffset: 0,
  hasMoreJobs: false,
  loadingMoreJobs: false,
  homeCoords: null,
  jobs: [],
  totalAds: 0,
  totalVacancies: 0,
  filteredOutCount: 0,
  selectedJobId: null,
  radarJobs: [],
  radarNewCount: 0,
  radarScanning: false,
  radarScannedOnce: false,
  batchQueue: [],
  batchQueueSource: 'filter',
  modalJob: null,
  modalIsTest: false,
  modalCvProfileId: '',
  modalActiveTweak: '',
  showSavedOnly: false,
  editingCvProfileId: '',
  externalJobDraft: null,
  modalReqSeq: 0,
  searchReqSeq: 0,
  engineReady: false,
  engineInfo: null,
  geminiOnline: false,
  atsSessionInfo: null,
  updaterState: null,
  autoRunning: false,
  autoStopRequested: false,
  retryingFailed: false,
  stopRetryFailed: false,
  settingsDirty: false,
  trainingOverview: null,
  trainingScanResults: [],
  trainingRunning: false,
  pendingClearApplied: false,
  botActiveInModal: false
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function hydrateIcons() {
  document.querySelectorAll('[data-icon]').forEach((el) => {
    const name = el.getAttribute('data-icon');
    const size = Number(el.getAttribute('data-size')) || 15;
    el.innerHTML = icon(name, size);
  });
}

function showToast(msg, type = 'info') {
  const container = $('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, 3800);
}

function formatDateSv(iso) {
  if (!iso) return 'Okänt datum';
  try {
    return new Date(iso).toLocaleDateString('sv-SE', {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
  } catch {
    return String(iso).slice(0, 10);
  }
}

function countWords(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function isSuccessStatus(status) {
  return status === 'confirmed' || status === 'submitted' || status === 'sent';
}

function getJobApplyUrl(job) {
  return (
    job?._applyMeta?.url ||
    job?.application_details?.url ||
    job?.webpage_url ||
    (job?.id ? `https://arbetsformedlingen.se/platsbanken/annonser/${job.id}` : '')
  );
}

function getJobDesc(job) {
  return job?.description?.text || job?.description?.text_formatted || '';
}

function formatCommuteBadge(job, { compact = true } = {}) {
  const c = job?._commute;
  if (!c || typeof c.primaryMin !== 'number') return '';
  const isCar = c.mode === 'car';
  const icoName = isCar ? 'car' : 'bus';
  const prefix = isCar ? '' : '~';
  const label = `${prefix}${c.primaryMin} min`;
  const title = `Bil: ${c.driveMin} min (${c.roadKm} km väg) • Kollektivtrafik: ~${c.transitMin} min`;
  const cls = c.primaryMin <= 30 ? 'badge-success' : c.primaryMin <= 55 ? 'badge-accent' : 'badge-warn';
  const style = compact ? 'padding:1px 6px;font-size:10px;' : '';
  return `<span class="badge ${cls}" style="${style}" title="${escapeHtml(title)}">${icon(icoName, compact ? 10 : 12)} ${escapeHtml(label)}</span>`;
}

function formatAtsBadge(job) {
  const ats = job?._ats;
  if (!ats || ats.id === 'web' || ats.id === 'platsbanken') return '';
  const cls = ats.compat === 'handover' ? 'compat-handover' : ats.compat === 'email' ? 'compat-email' : 'compat-auto';
  return `<span class="ats-badge ${cls}" title="${escapeHtml(ats.hint || ats.label)}">${escapeHtml(ats.label)}</span>`;
}

function formatMatchedCvBadge(job, { compact = true } = {}) {
  const m = job?._matchedCv;
  if (!m || m.id === 'default' || m.matchMode !== 'auto') return '';
  const style = compact ? 'padding:1px 6px;font-size:10px;' : '';
  return `<span class="badge badge-accent" style="${style}" title="Auto-vald CV-profil för detta jobb">${icon('layers', compact ? 10 : 12)} CV: ${escapeHtml(m.name)}</span>`;
}

function daysUntilDeadline(deadlineIso) {
  if (!deadlineIso) return null;
  const t = new Date(deadlineIso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.ceil((t - Date.now()) / 86400000);
}

function formatDeadlineCountdownBadge(job) {
  const days = daysUntilDeadline(job?.application_deadline);
  if (days === null || days < 0 || days > 3) return '';
  const label = days === 0 ? 'Sista dag idag!' : days === 1 ? '1 dag kvar!' : `${days} dagar kvar`;
  return `<span class="badge badge-warn" style="padding:1px 6px;font-size:10px;" title="Sista ansökningsdag ${escapeHtml(formatDateSv(job.application_deadline))}">${icon('clock', 10)} ${label}</span>`;
}

function isJobBookmarked(jobId) {
  const list = state.settings?.savedJobs || [];
  return list.some((x) => String(x.id) === String(jobId));
}

function updateSavedJobsCount() {
  const count = (state.settings?.savedJobs || []).length;
  if ($('saved-jobs-count')) $('saved-jobs-count').textContent = String(count);
  $('search-only-saved-btn')?.classList.toggle('saved-toggle-active', !!state.showSavedOnly);
}

function setSettingsDirty(dirty) {
  state.settingsDirty = !!dirty;
  $('unsaved-dot')?.classList.toggle('hidden', !state.settingsDirty);
  const lbl = $('save-profile-label');
  if (lbl) lbl.textContent = state.settingsDirty ? 'Spara ändringar *' : 'Spara ändringar';
}

function renderOnboardingBanner() {
  const el = $('onboarding-banner');
  if (!el) return;
  const p = state.profile || {};
  const missing = [];
  if (!String(p.name || '').trim() || !String(p.email || '').trim()) missing.push('Kontaktuppgifter (namn & e-post)');
  if (!String(p.apiKey || '').trim()) missing.push('Gemini API-nyckel');
  if (state.cv?.isDefault) missing.push('Eget PDF-CV (valfritt)');

  if (!missing.length || (missing.length === 1 && missing[0].includes('valfritt'))) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML = `
    <div><strong>Kom igång:</strong> Fyll i ${escapeHtml(missing.join(' + '))} så fungerar skräddarsydda brev, AI-matchning och Auto-Ansökan fullt ut.</div>
    <button type="button" id="onboarding-go-settings" class="btn btn-primary btn-xs">Öppna Profil &amp; Inställningar</button>
  `;
  $('onboarding-go-settings')?.addEventListener('click', () => {
    switchView('settings');
    if (!String(p.apiKey || '').trim() && String(p.name || '').trim()) switchSubtab('ai');
    else switchSubtab('profile');
  });
}

function renderBatchPreflightBar() {
  const el = $('batch-preflight-bar');
  if (!el) return;
  const p = state.profile || {};
  const hasContact = !!(String(p.name || '').trim() && String(p.email || '').trim());
  const hasGemini = state.geminiOnline || !!String(p.apiKey || '').trim();
  const hasCustomCv = !!(state.cv && !state.cv.isDefault);
  const hasSession = !!state.atsSessionInfo?.exists;

  const pill = (ok, label, subtab) =>
    `<button type="button" class="preflight-pill ${ok ? 'ok' : 'warn'}" data-preflight-subtab="${subtab}" title="Klicka för att öppna inställningar">${icon(ok ? 'check' : 'alert', 12)} ${escapeHtml(label)}</button>`;

  el.innerHTML = `
    <span style="font-weight:700;color:var(--text-secondary);">Redo-kontroll:</span>
    ${pill(state.engineReady, state.engineReady ? 'Motor redo' : 'Webbläsare saknas', 'engine')}
    ${pill(hasContact, hasContact ? 'Kontaktuppgifter OK' : 'Saknar namn/e-post', 'profile')}
    ${pill(hasCustomCv, hasCustomCv ? `CV: ${state.cv.name}` : 'Standard-CV (ladda upp PDF)', 'profile')}
    ${pill(hasGemini, hasGemini ? 'Gemini AI OK' : 'Saknar Gemini-nyckel', 'ai')}
    ${pill(hasSession, hasSession ? 'ATS-session sparad' : 'Ingen ATS-session', 'forms')}
  `;

  el.querySelectorAll('[data-preflight-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchView('settings');
      switchSubtab(btn.dataset.preflightSubtab);
    });
  });
}

function getVisibleSearchJobs() {
  const sourceList = state.showSavedOnly ? state.settings?.savedJobs || [] : state.jobs;
  const hideApplied = !state.showSavedOnly && Boolean($('search-hide-applied')?.checked);
  const sortBy = $('search-sort')?.value || 'newest';
  const appliedSet = hideApplied ? new Set(state.appliedJobs.map((a) => String(a.jobId))) : null;

  let list = hideApplied ? sourceList.filter((j) => !appliedSet.has(String(j.id))) : [...sourceList];

  if (sortBy === 'commute') {
    list.sort((a, b) => {
      const ca = a._commute?.primaryMin ?? (typeof a._distanceKm === 'number' ? a._distanceKm * 2 : 9999);
      const cb = b._commute?.primaryMin ?? (typeof b._distanceKm === 'number' ? b._distanceKm * 2 : 9999);
      return ca - cb;
    });
  } else if (sortBy === 'deadline') {
    list.sort((a, b) => {
      const da = a.application_deadline ? new Date(a.application_deadline).getTime() : Number.MAX_SAFE_INTEGER;
      const db = b.application_deadline ? new Date(b.application_deadline).getTime() : Number.MAX_SAFE_INTEGER;
      return da - db;
    });
  }
  return list;
}

function persistLastSearchState() {
  const payload = {
    q: $('search-q')?.value || '',
    regions: [...state.selectedRegions],
    categories: [...state.selectedCategories],
    radiusKm: state.searchRadiusKm,
    maxCommuteMin: Number($('search-commute')?.value || 0) || 0,
    published: $('search-published')?.value || 'all',
    remote: Boolean($('search-remote')?.checked),
    realisticOnly: $('search-realistic')?.checked ?? true,
    hideApplied: Boolean($('search-hide-applied')?.checked),
    sortBy: $('search-sort')?.value || 'newest'
  };
  api.saveSettings({ lastSearch: payload }).then((s) => {
    if (s) state.settings = s;
  }).catch(() => {});
}

function addJobToBatchQueue(job) {
  if (!job) return;
  if (job._applyMeta?.type === 'email') {
    showToast('Detta är ett e-postjobb — använd ".eml-utkast" eller "Ansök med AI" direkt istället.', 'warn');
    return;
  }
  const exists = state.batchQueue.some((item) => String(item.job?.id) === String(job.id));
  if (exists) {
    showToast('Jobbet finns redan i din Auto-Ansökan-kö.', 'info');
    return;
  }
  state.batchQueue.push({ job, checked: true, aiScore: null, aiReason: '' });
  state.batchQueueSource = 'manual';
  renderBatchQueueList(
    `<div class="success-banner">Manuellt tillagd kö: <strong>${state.batchQueue.filter((x) => x.checked).length}</strong> av ${state.batchQueue.length} valda jobb.</div>`
  );
  showToast(`Lade till "${job.headline}" i Auto-Ansökan (${state.batchQueue.length} i kö)!`, 'success');
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return true;
    } catch {
      return false;
    }
  }
}

// ==================== THEME & NAVIGATION ====================
function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
  const icoEl = $('theme-toggle-icon');
  if (icoEl) icoEl.innerHTML = icon(t === 'dark' ? 'sun' : 'moon', 15);
  api.setThemeOverlay(t).catch(() => {});
}

function switchView(view) {
  if (state.activeView === 'settings' && view !== 'settings' && state.settingsDirty) {
    showToast('Obs: Du har osparade ändringar i Profil & Inställningar (klicka "Spara ändringar").', 'warn');
  }
  state.activeView = view;
  document.querySelectorAll('.view-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `view-${view}`);
  });
  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  if ($('titlebar-crumb')) $('titlebar-crumb').textContent = VIEW_LABELS[view] || view;

  if (view === 'batch') renderBatchPreflightBar();
  if (view === 'applied') renderAppliedJobs();
  if (view === 'radar' && !state.radarScannedOnce && !state.radarScanning) {
    runRadarScan({ silent: false, notifyOnNew: false });
  }
  if (view === 'settings') {
    if (!state.settingsDirty) loadSettingsForm();
    refreshEngineStatus();
    refreshIssueInboxStatus();
    refreshAtsSessionStatus();
    refreshTrainingOverview();
  }
}

function switchSubtab(subtab) {
  state.activeSubtab = subtab;
  document.querySelectorAll('.subtab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.subtab === subtab);
  });
  document.querySelectorAll('.settings-pane').forEach((p) => {
    p.classList.toggle('active', p.id === `subtab-${subtab}`);
  });
}

// ==================== AUTO-UPDATER UI ====================
function renderUpdaterState(u) {
  if (!u) return;
  state.updaterState = u;

  const badge = $('updater-settings-badge');
  const statusEl = $('updater-settings-status');
  const installSettingsBtn = $('install-update-settings-btn');
  const titleBtn = $('titlebar-update-btn');
  const titleLabel = $('titlebar-update-label');
  const sideCard = $('sidebar-update-card');
  const sideTitle = $('sidebar-update-title');
  const sideMsg = $('sidebar-update-msg');
  const sideProgWrap = $('sidebar-update-progress-wrap');
  const sideBar = $('sidebar-update-bar');
  const sideBtn = $('sidebar-update-action-btn');

  if (badge) {
    badge.textContent =
      u.status === 'downloaded'
        ? `v${u.availableVersion} redo`
        : u.status === 'downloading'
          ? `Laddar ner ${u.progress}%`
          : `v${u.currentVersion}`;
    badge.className = `badge ${
      u.status === 'downloaded'
        ? 'badge-success'
        : u.status === 'downloading' || u.status === 'available'
          ? 'badge-accent'
          : u.status === 'error'
            ? 'badge-warn'
            : 'badge-neutral'
    }`;
  }

  if (statusEl && u.message) {
    const checkedSuffix = u.lastCheckedAt
      ? ` (kontrollerad ${new Date(u.lastCheckedAt).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' })})`
      : '';
    statusEl.textContent = `${u.message}${checkedSuffix}`;
  }

  installSettingsBtn?.classList.toggle('hidden', u.status !== 'downloaded');

  if (u.status === 'downloaded') {
    titleBtn?.classList.remove('hidden');
    if (titleLabel) titleLabel.textContent = `Uppdatera till v${u.availableVersion}`;
    sideCard?.classList.remove('hidden', 'downloading');
    if (sideTitle) sideTitle.textContent = `Uppdatering v${u.availableVersion} klar`;
    if (sideMsg) sideMsg.textContent = 'Starta om appen för att installera automatiskt.';
    sideProgWrap?.classList.add('hidden');
    if (sideBtn) {
      sideBtn.textContent = 'Starta om & uppdatera';
      sideBtn.className = 'btn btn-success btn-xs';
      sideBtn.classList.remove('hidden');
    }
  } else if (u.status === 'downloading') {
    titleBtn?.classList.add('hidden');
    sideCard?.classList.remove('hidden');
    sideCard?.classList.add('downloading');
    if (sideTitle) sideTitle.textContent = `Laddar ner v${u.availableVersion || ''}...`;
    if (sideMsg) sideMsg.textContent = `${u.progress || 0}% klart`;
    sideProgWrap?.classList.remove('hidden');
    if (sideBar) sideBar.style.width = `${u.progress || 0}%`;
    sideBtn?.classList.add('hidden');
  } else if (u.status === 'available' && !u.canAutoInstall) {
    titleBtn?.classList.add('hidden');
    sideCard?.classList.remove('hidden', 'downloading');
    if (sideTitle) sideTitle.textContent = `Ny version v${u.availableVersion}`;
    if (sideMsg) sideMsg.textContent = 'Finns redo på GitHub Releases.';
    sideProgWrap?.classList.add('hidden');
    if (sideBtn) {
      sideBtn.textContent = 'Öppna GitHub Releases';
      sideBtn.className = 'btn btn-primary btn-xs';
      sideBtn.classList.remove('hidden');
    }
  } else {
    titleBtn?.classList.add('hidden');
    sideCard?.classList.add('hidden');
  }
}

async function refreshIssueInboxStatus() {
  try {
    const info = await api.getIssueInboxStatus();
    if ($('issue-inbox-badge')) {
      $('issue-inbox-badge').textContent = `${info.pendingCount} väntande`;
      $('issue-inbox-badge').className = `badge ${info.pendingCount > 0 ? 'badge-warn' : 'badge-neutral'}`;
    }
    if ($('issue-inbox-status')) {
      $('issue-inbox-status').textContent = `Inkorg: ${info.pendingDir} (API-nycklar, lösenord, e-post och personnummer rensas bort automatiskt).`;
    }
  } catch {}
}

async function handleReportIssueToAntigravity(jobId) {
  try {
    const res = await api.reportIssueToAntigravity(jobId);
    if (!res.ok) {
      showToast(res.error || 'Kunde inte skapa felrapport.', 'error');
      return;
    }
    state.appliedJobs = res.appliedJobs || state.appliedJobs;
    if (res.clipboardPrompt) {
      await copyToClipboard(res.clipboardPrompt);
    }
    refreshIssueInboxStatus();
    if (state.activeView === 'applied') renderAppliedJobs();
    showToast('Felrapport sparad i Antigravity-inkorgen & kopierad till urklipp!', 'success');
  } catch (err) {
    showToast(`Fel vid rapportering: ${err.message}`, 'error');
  }
}

// ==================== ENGINE & GEMINI STATUS ====================
async function refreshEngineStatus() {
  const dot = $('status-engine-dot');
  const lbl = $('status-engine-label');
  const badge = $('engine-settings-badge');
  const detail = $('engine-browser-detail');

  try {
    const res = await api.getEngineStatus();
    state.engineReady = !!res.ok;
    state.engineInfo = res;
    renderBatchPreflightBar();
    if (dot) dot.className = `status-dot ${res.ok ? 'online' : 'warn'}`;
    if (lbl) lbl.textContent = res.ok ? `Auto-Apply v${res.version}: Redo` : 'Auto-Apply: Saknar webbläsare';
    if (badge) {
      badge.className = `badge ${res.ok ? 'badge-success' : 'badge-warn'}`;
      badge.textContent = res.ok ? `Redo (v${res.version})` : 'Webbläsare saknas';
    }
    if (detail) {
      detail.textContent = res.ok
        ? `${res.browser.engine} — redo att köra ansökningar lokalt.`
        : 'Ingen Chromium/Edge/Chrome hittades. Klicka på Installera Chromium.';
    }
  } catch (err) {
    state.engineReady = false;
    if (dot) dot.className = 'status-dot error';
    if (lbl) lbl.textContent = 'Auto-Apply: Fel';
    if (detail) detail.textContent = err.message;
  }
}

async function verifyGeminiStatus(showBanner = false) {
  const dot = $('status-gemini-dot');
  const lbl = $('status-gemini-label');
  const st = $('apikey-test-status');

  if (!state.profile.apiKey) {
    if (dot) dot.className = 'status-dot warn';
    if (lbl) lbl.textContent = 'Gemini AI: Saknar nyckel';
    if (showBanner && st) {
      st.className = 'warn-banner';
      st.textContent = 'Ingen Gemini API-nyckel angiven ännu.';
      st.classList.remove('hidden');
    }
    return;
  }

  if (showBanner && st) {
    st.className = 'info-banner';
    st.textContent = 'Testar anslutning till Gemini AI...';
    st.classList.remove('hidden');
  }

  try {
    const res = await api.testGeminiKey(state.profile.apiKey);
    state.geminiOnline = true;
    renderBatchPreflightBar();
    if (dot) dot.className = 'status-dot online';
    if (lbl) lbl.textContent = `Gemini: ${res.model}`;
    if (st) {
      st.className = 'success-banner';
      st.textContent = `Ansluten till ${res.model} (svar: "${res.reply}")`;
      st.classList.remove('hidden');
    }
  } catch (err) {
    state.geminiOnline = false;
    renderBatchPreflightBar();
    if (dot) dot.className = 'status-dot error';
    if (lbl) lbl.textContent = 'Gemini AI: Ej ansluten';
    if (showBanner && st) {
      st.className = 'error-banner';
      st.textContent = err.message;
      st.classList.remove('hidden');
    }
  }
}

// ==================== DROPDOWNS & FILTERS ====================
function updateFilterLabelsAndChips() {
  const regNames = state.selectedRegions
    .map((id) => REGIONS.find((r) => r.id === id)?.name)
    .filter(Boolean);
  const catNames = state.selectedCategories
    .map((id) => state.categories.find((c) => c.id === id)?.name)
    .filter(Boolean);

  const regTrigger = $('region-dropdown-btn');
  const radiusActive = Number(state.searchRadiusKm) > 0;
  if (regTrigger) {
    regTrigger.classList.toggle('dimmed', radiusActive);
    regTrigger.title = radiusActive
      ? 'GPS-radie är aktiv (söker runt din hemort över länsgränser). Sätt radie till "Län" för att filtrera per län.'
      : 'Välj ett eller flera län';
  }

  if ($('region-dropdown-label')) {
    $('region-dropdown-label').textContent = radiusActive
      ? `Radie: ${state.searchRadiusKm} km`
      : regNames.length === 0
        ? 'Hela Sverige'
        : regNames.length === 1
          ? regNames[0]
          : `${regNames[0]} +${regNames.length - 1}`;
  }
  if ($('cat-dropdown-label')) {
    $('cat-dropdown-label').textContent =
      catNames.length === 0
        ? 'Alla yrkesområden'
        : catNames.length === 1
          ? catNames[0]
          : `${catNames[0]} +${catNames.length - 1}`;
  }

  const chips = $('active-chips');
  if (!chips) return;
  const html = [];
  if (radiusActive) {
    const locLbl = state.homeCoords?.label || state.profile?.city || 'hemort';
    html.push(
      `<span class="chip">${icon('navigation', 11)} Inom ${state.searchRadiusKm} km (${escapeHtml(locLbl)})<button type="button" data-remove-radius="1">×</button></span>`
    );
  } else {
    for (const id of state.selectedRegions) {
      const r = REGIONS.find((x) => x.id === id);
      if (r) {
        html.push(
          `<span class="chip">${escapeHtml(r.name)}<button type="button" data-remove-region="${escapeHtml(id)}">×</button></span>`
        );
      }
    }
  }
  for (const id of state.selectedCategories) {
    const c = state.categories.find((x) => x.id === id);
    if (c) {
      html.push(
        `<span class="chip">${escapeHtml(c.name)}<button type="button" data-remove-cat="${escapeHtml(id)}">×</button></span>`
      );
    }
  }
  chips.innerHTML = html.join('');

  chips.querySelectorAll('[data-remove-radius]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.searchRadiusKm = 0;
      if ($('search-radius')) $('search-radius').value = '0';
      updateFilterLabelsAndChips();
      runJobSearch();
    });
  });
  chips.querySelectorAll('[data-remove-region]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedRegions = state.selectedRegions.filter((x) => x !== btn.dataset.removeRegion);
      renderFilterDropdowns();
      runJobSearch();
    });
  });
  chips.querySelectorAll('[data-remove-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedCategories = state.selectedCategories.filter((x) => x !== btn.dataset.removeCat);
      renderFilterDropdowns();
      runJobSearch();
    });
  });
}

function renderSavedPresets() {
  const listEl = $('saved-presets-list');
  if (!listEl) return;
  const presets = Array.isArray(state.settings?.savedSearches) ? state.settings.savedSearches : [];
  if (!presets.length) {
    listEl.innerHTML = '';
    return;
  }
  listEl.innerHTML = presets
    .map(
      (p) => `<div class="preset-pill" data-apply-preset="${escapeHtml(p.id)}" title="Klicka för att ladda sparad sökning">
        ${icon('bookmark', 11)}
        <span>${escapeHtml(p.name)}</span>
        <button type="button" class="preset-del" data-del-preset="${escapeHtml(p.id)}" title="Ta bort sparad sökning">×</button>
      </div>`
    )
    .join('');

  listEl.querySelectorAll('[data-apply-preset]').forEach((pill) => {
    pill.addEventListener('click', (e) => {
      if (e.target.closest('[data-del-preset]')) return;
      const preset = (state.settings?.savedSearches || []).find((p) => p.id === pill.dataset.applyPreset);
      if (!preset) return;
      if ($('search-q')) $('search-q').value = preset.q || '';
      state.selectedRegions = Array.isArray(preset.regions) ? [...preset.regions] : [];
      state.selectedCategories = Array.isArray(preset.categories) ? [...preset.categories] : [];
      state.searchRadiusKm = Number(preset.radiusKm) || 0;
      if ($('search-radius')) $('search-radius').value = String(state.searchRadiusKm);
      if ($('search-commute')) $('search-commute').value = String(Number(preset.maxCommuteMin) || 0);
      if ($('search-published')) $('search-published').value = preset.published || 'all';
      if ($('search-remote')) $('search-remote').checked = !!preset.remote;
      if ($('search-realistic')) $('search-realistic').checked = preset.realisticOnly !== false;
      renderFilterDropdowns();
      runJobSearch();
      showToast(`Laddade sökning: ${preset.name}`, 'info');
    });
  });

  listEl.querySelectorAll('[data-del-preset]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const res = await api.deleteSearchPreset(btn.dataset.delPreset);
      if (res?.settings) state.settings = res.settings;
      renderSavedPresets();
    });
  });
}

function renderFilterDropdowns() {
  const regMenu = $('region-dropdown-menu');
  if (regMenu) {
    regMenu.innerHTML = REGIONS.map((r) => {
      const checked = state.selectedRegions.includes(r.id) ? 'checked' : '';
      return `<label class="dropdown-option"><input type="checkbox" value="${escapeHtml(r.id)}" ${checked} class="region-cb"><span>${escapeHtml(r.name)}</span></label>`;
    }).join('');
    regMenu.querySelectorAll('.region-cb').forEach((cb) => {
      cb.addEventListener('change', () => {
        if (cb.checked) {
          if (!state.selectedRegions.includes(cb.value)) state.selectedRegions.push(cb.value);
        } else {
          state.selectedRegions = state.selectedRegions.filter((x) => x !== cb.value);
        }
        updateFilterLabelsAndChips();
      });
    });
  }

  const catMenu = $('cat-dropdown-menu');
  if (catMenu) {
    catMenu.innerHTML = state.categories
      .map((c) => {
        const checked = state.selectedCategories.includes(c.id) ? 'checked' : '';
        return `<label class="dropdown-option"><input type="checkbox" value="${escapeHtml(c.id)}" ${checked} class="cat-cb"><span>${escapeHtml(c.name)}</span></label>`;
      })
      .join('');
    catMenu.querySelectorAll('.cat-cb').forEach((cb) => {
      cb.addEventListener('change', () => {
        if (cb.checked) {
          if (!state.selectedCategories.includes(cb.value)) state.selectedCategories.push(cb.value);
        } else {
          state.selectedCategories = state.selectedCategories.filter((x) => x !== cb.value);
        }
        updateFilterLabelsAndChips();
      });
    });
  }

  updateFilterLabelsAndChips();
}

function populateStaticSelects() {
  const regOpts =
    '<option value="">Hela Sverige</option>' +
    REGIONS.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`).join('');
  const catOpts =
    '<option value="">Alla yrkesområden</option>' +
    state.categories.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');

  const agentReg = $('agent-region');
  if (agentReg) {
    const prev = agentReg.value || DEFAULT_REGION_ID;
    agentReg.innerHTML = regOpts;
    agentReg.value = prev;
  }

  const autoReg = $('auto-region');
  if (autoReg) {
    const prev = autoReg.value || state.settings?.autoConfig?.region || DEFAULT_REGION_ID;
    autoReg.innerHTML = regOpts;
    autoReg.value = prev;
  }

  const autoCat = $('auto-cat');
  if (autoCat) {
    const prev = autoCat.value || state.settings?.autoConfig?.cat || '';
    autoCat.innerHTML = catOpts;
    autoCat.value = prev;
  }
}

// ==================== VIEW 1: JOB SEARCH ====================
async function runJobSearch({ append = false } = {}) {
  const reqId = ++state.searchReqSeq;
  const listEl = $('job-list');
  const summaryEl = $('results-summary');
  const actionsEl = $('results-actions');

  if (!append) {
    state.searchOffset = 0;
    state.hasMoreJobs = false;
    if (summaryEl) summaryEl.textContent = 'Hämtar annonser från Arbetsförmedlingen...';
    if (listEl) {
      listEl.innerHTML = `<div class="empty-state"><p>Söker lediga jobb...</p></div>`;
    }
  } else {
    state.loadingMoreJobs = true;
    const moreBtn = $('load-more-jobs-btn');
    if (moreBtn) {
      moreBtn.disabled = true;
      moreBtn.textContent = 'Laddar fler annonser...';
    }
  }

  try {
    const q = $('search-q')?.value || '';
    const published = $('search-published')?.value || 'all';
    const remote = $('search-remote')?.checked || false;
    const realisticOnly = $('search-realistic')?.checked ?? true;
    const radiusKm = Number($('search-radius')?.value || 0) || 0;
    const maxCommuteMin = Number($('search-commute')?.value || 0) || 0;
    state.searchRadiusKm = radiusKm;
    if (!append) persistLastSearchState();

    const res = await api.searchJobs({
      q,
      regions: state.selectedRegions,
      categories: state.selectedCategories,
      radiusKm,
      maxCommuteMin,
      published,
      remote,
      realisticOnly,
      limit: 100,
      offset: state.searchOffset
    });

    if (reqId !== state.searchReqSeq) return; // Stale search

    if (res.homeCoords) {
      state.homeCoords = res.homeCoords;
      updateFilterLabelsAndChips();
    }
    if (res.radiusWarning) {
      showToast(res.radiusWarning, 'warn');
    }

    const incoming = res.jobs || [];
    if (append) {
      const existingIds = new Set(state.jobs.map((j) => j.id));
      for (const j of incoming) {
        if (!existingIds.has(j.id)) {
          existingIds.add(j.id);
          state.jobs.push(j);
        }
      }
      state.filteredOutCount += res.filteredOutCount || 0;
    } else {
      state.jobs = incoming;
      state.filteredOutCount = res.filteredOutCount || 0;
    }

    const rawFetched = Number(res.rawFetchedCount ?? res.rawCount ?? 0);
    state.searchOffset += rawFetched;
    state.totalAds = res.totalAds || state.jobs.length;
    state.totalVacancies = res.totalVacancies || 0;
    state.hasMoreJobs = rawFetched >= 100 && state.searchOffset < state.totalAds && state.searchOffset < 1900;

    if (summaryEl) {
      const filtNote =
        realisticOnly && state.filteredOutCount > 0 ? ` • ${state.filteredOutCount} bortfiltrerade` : '';
      summaryEl.innerHTML = `<strong>${state.jobs.length}</strong> av ${state.totalAds} annonser (${state.totalVacancies} tjänster)${filtNote}`;
    }

    if (actionsEl) {
      actionsEl.innerHTML =
        realisticOnly && state.jobs.length === 0 && res.rawCount > 0
          ? `<button type="button" id="disable-cv-filter-quick" class="btn btn-warn btn-xs">Visa alla ${res.rawCount}</button>`
          : '';
      $('disable-cv-filter-quick')?.addEventListener('click', () => {
        if ($('search-realistic')) $('search-realistic').checked = false;
        runJobSearch();
      });
    }

    renderJobList();
    if (!append) {
      const visible = getVisibleSearchJobs();
      if (visible.length > 0) {
        selectJob(visible[0].id);
      } else if ($('job-detail')) {
        $('job-detail').innerHTML = `<div class="empty-state">
          ${icon('search', 36)}
          <h3>Inga annonser hittades</h3>
          <p>Prova att bredda sökordet, öka GPS-radien, stänga av "Dölj redan sökta" eller stänga av CV-filtret.</p>
        </div>`;
      }
    }
  } catch (err) {
    if (reqId !== state.searchReqSeq) return;
    if (summaryEl) summaryEl.textContent = 'Sökningen misslyckades';
    if (!append && listEl) {
      listEl.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
    } else {
      showToast(`Kunde inte ladda fler: ${err.message}`, 'error');
    }
  } finally {
    state.loadingMoreJobs = false;
  }
}

function renderJobList() {
  updateSavedJobsCount();
  const listEl = $('job-list');
  if (!listEl) return;
  const visibleJobs = getVisibleSearchJobs();
  if (!visibleJobs.length) {
    const note = state.showSavedOnly
      ? 'Inga sparade favoritjobb ännu. Klicka på stjärnan "Spara jobb" i valfri annons för att spara den hit.'
      : state.jobs.length > 0 && $('search-hide-applied')?.checked
        ? 'Alla annonser i träfflistan är redan sökta. Stäng av "Dölj redan sökta" eller ladda fler annonser.'
        : 'Inga matchande annonser med nuvarande filter.';
    listEl.innerHTML = `<div class="empty-state"><p>${escapeHtml(note)}</p></div>`;
    return;
  }

  const appliedMap = new Map(state.appliedJobs.map((a) => [String(a.jobId), a]));

  const cardsHtml = visibleJobs
    .map((job) => {
      const isSelected = String(job.id) === String(state.selectedJobId);
      const appRec = appliedMap.get(String(job.id));
      const employer = job.employer?.name || 'Okänd arbetsgivare';
      const city = job.workplace_address?.municipality || job.workplace_address?.region || 'Sverige';
      const pub = formatDateSv(job.publication_date);
      const isEmailOnly = job._applyMeta?.type === 'email';
      const distBadge =
        typeof job._distanceKm === 'number'
          ? `<span class="badge badge-accent" style="padding:1px 6px;font-size:10px;">${job._distanceKm} km</span>`
          : '';
      const commuteBadge = formatCommuteBadge(job, { compact: true });
      const atsBadge = formatAtsBadge(job);
      const cvBadge = formatMatchedCvBadge(job, { compact: true });
      const urgentDeadline = formatDeadlineCountdownBadge(job);
      const isRolling = (job._highlights || []).some((h) => h.id === 'rolling');
      const bookmarked = isJobBookmarked(job.id);

      return `<div class="job-card ${isSelected ? 'selected' : ''}" data-job-id="${escapeHtml(job.id)}">
        <div class="job-card-top">
          <h3 class="job-card-title">${bookmarked ? `<span style="color:#f59e0b;margin-right:4px;" title="Sparat jobb">★</span>` : ''}${escapeHtml(job.headline || 'Utan titel')}</h3>
          ${
            appRec
              ? `<span class="badge ${appRec.stage === 'test_pending' || appRec.pendingTest ? 'badge-warn' : isSuccessStatus(appRec.status) ? 'badge-success' : 'badge-warn'}">${
                  appRec.stage === 'test_pending' || appRec.pendingTest
                    ? 'Test väntar'
                    : isSuccessStatus(appRec.status)
                      ? 'Sökt'
                      : 'Försökt'
                }</span>`
              : ''
          }
        </div>
        <p class="job-card-employer">${escapeHtml(employer)}</p>
        <div class="job-card-meta">
          <span>${icon('mapPin', 12)} ${escapeHtml(city)}</span>
          ${commuteBadge || distBadge}
          ${cvBadge}
          ${atsBadge}
          ${urgentDeadline}
          ${isRolling ? '<span class="badge badge-warn" style="padding:1px 6px;font-size:10px;">Löpande urval</span>' : ''}
          <span>${icon('calendar', 12)} ${escapeHtml(pub)}</span>
          ${isEmailOnly && !atsBadge ? `<span class="badge badge-neutral" style="padding:1px 6px;font-size:10px;">E-post</span>` : ''}
        </div>
      </div>`;
    })
    .join('');

  const loadMoreHtml = !state.showSavedOnly && state.hasMoreJobs
    ? `<div class="load-more-wrap">
        <button type="button" id="load-more-jobs-btn" class="btn btn-secondary btn-sm" style="width: 100%;">
          Ladda fler annonser (visar ${state.jobs.length} av ${state.totalAds})
        </button>
      </div>`
    : '';

  listEl.innerHTML = cardsHtml + loadMoreHtml;

  listEl.querySelectorAll('.job-card').forEach((card) => {
    card.addEventListener('click', () => selectJob(card.dataset.jobId));
  });
  $('load-more-jobs-btn')?.addEventListener('click', () => {
    if (!state.loadingMoreJobs) runJobSearch({ append: true });
  });
}

function selectJob(jobId) {
  state.selectedJobId = jobId;
  document.querySelectorAll('.job-card').forEach((el) => {
    el.classList.toggle('selected', String(el.dataset.jobId) === String(jobId));
  });

  const pool = state.showSavedOnly ? state.settings?.savedJobs || [] : state.jobs;
  const job = pool.find((j) => String(j.id) === String(jobId)) || state.jobs.find((j) => String(j.id) === String(jobId));
  const detail = $('job-detail');
  if (!job || !detail) return;

  const employer = job.employer?.name || 'Okänd arbetsgivare';
  const city = job.workplace_address?.municipality || job.workplace_address?.region || 'Sverige';
  const applyUrl = getJobApplyUrl(job);
  const desc = getJobDesc(job);
  const applyMeta = job._applyMeta || { type: 'web', email: '' };
  const empType = job.employment_type?.label || '';
  const workHours = job.working_hours_type?.label || '';
  const bookmarked = isJobBookmarked(job.id);
  const highlights = Array.isArray(job._highlights) ? job._highlights : [];
  const contacts = Array.isArray(job._contacts) && job._contacts.length
    ? job._contacts
    : Array.isArray(job.application_contacts)
      ? job.application_contacts.filter((c) => c && (c.name || c.email || c.telephone))
      : [];

  const highlightsHtml = highlights
    .map((h) => `<span class="badge badge-${escapeHtml(h.tone || 'neutral')}" title="${escapeHtml(h.hint || '')}">${escapeHtml(h.label)}</span>`)
    .join('');

  const contactsHtml = contacts.length
    ? `<div class="recruiter-box">
        <div style="font-weight:700;color:var(--text-primary);display:flex;align-items:center;gap:6px;">${icon('user', 13)} Kontaktpersoner / Rekryterare</div>
        ${contacts
          .map(
            (c) => `<div class="recruiter-row">
              <strong>${escapeHtml(c.name || c.description || 'Kontakt')}</strong>
              ${c.description && c.name ? `<span style="color:var(--text-muted);">(${escapeHtml(c.description)})</span>` : ''}
              ${
                c.email
                  ? `<button type="button" data-copy-contact="${escapeHtml(c.email)}" class="btn btn-ghost btn-xs" title="Kopiera e-post">${icon('mail', 12)} ${escapeHtml(c.email)}</button>`
                  : ''
              }
              ${
                c.telephone
                  ? `<button type="button" data-copy-contact="${escapeHtml(c.telephone)}" class="btn btn-ghost btn-xs" title="Kopiera telefonnummer">${icon('phone', 12)} ${escapeHtml(c.telephone)}</button>`
                  : ''
              }
            </div>`
          )
          .join('')}
      </div>`
    : '';

  detail.innerHTML = `<div class="detail-card">
    <div class="detail-header">
      <div style="flex: 1; min-width: 240px;">
        <h2 class="detail-title">${escapeHtml(job.headline || '')}</h2>
        <p class="detail-employer">${escapeHtml(employer)}</p>
        <div class="detail-pills">
          <span class="badge badge-neutral">${icon('mapPin', 12)} ${escapeHtml(city)}</span>
          ${typeof job._distanceKm === 'number' ? `<span class="badge badge-accent">${icon('navigation', 11)} ${job._distanceKm} km bort</span>` : ''}
          ${formatCommuteBadge(job, { compact: false })}
          ${formatMatchedCvBadge(job, { compact: false })}
          <span id="detail-resrobot-pill"></span>
          ${
            state.profile?.trafiklabApiKey && Array.isArray(job.workplace_address?.coordinates)
              ? `<button type="button" id="detail-resrobot-btn" class="btn btn-ghost btn-xs" style="padding:2px 7px;font-size:11px;">${icon('bus', 11)} Exakt buss/tågtid</button>`
              : ''
          }
          <span class="badge badge-neutral">${icon('calendar', 12)} Publicerad ${escapeHtml(formatDateSv(job.publication_date))}</span>
          ${job.application_deadline ? `<span class="badge badge-warn">${icon('clock', 12)} Sista dag ${escapeHtml(formatDateSv(job.application_deadline))}</span>` : ''}
          ${empType ? `<span class="badge badge-neutral">${escapeHtml(empType)}</span>` : ''}
          ${workHours ? `<span class="badge badge-neutral">${escapeHtml(workHours)}</span>` : ''}
          ${
            applyMeta.type === 'email'
              ? `<span class="badge badge-accent">${icon('mail', 12)} E-postansökan: ${escapeHtml(applyMeta.email)}</span>`
              : `<span class="badge ${job._ats?.compat === 'handover' ? 'badge-warn' : 'badge-success'}" title="${escapeHtml(job._ats?.hint || '')}">${icon('globe', 12)} ${escapeHtml(job._ats?.label || 'Webbformulär')}</span>`
          }
          ${highlightsHtml}
        </div>
      </div>
      <div class="stack" style="gap: 8px; align-items: flex-end;">
        <div class="row">
          <button type="button" id="detail-apply-ai-btn" class="btn btn-primary">
            ${icon('sparkles', 15)}
            ${applyMeta.type === 'email' ? 'Skräddarsy & skicka e-post' : 'Ansök med AI'}
          </button>
          ${
            applyMeta.type !== 'email'
              ? `<button type="button" id="detail-add-queue-btn" class="btn btn-accent-soft btn-sm" title="Lägg till i Auto-Ansökan-kön för att söka flera valda jobb i följd">
                  ${icon('listPlus', 14)}
                  + Auto-kö
                </button>`
              : ''
          }
          ${
            applyMeta.type === 'email' && applyMeta.email
              ? `<button type="button" id="detail-eml-btn" class="btn btn-success btn-sm" title="Öppnar färdigt e-postutkast i din mejlklient med CV bifogat">
                  ${icon('mail', 14)}
                  .eml-utkast (med CV)
                </button>
                <button type="button" id="detail-gmail-btn" class="btn btn-accent-soft btn-sm">
                  ${icon('external', 14)}
                  Gmail
                </button>`
              : ''
          }
          <button type="button" id="detail-open-ext-btn" class="btn btn-secondary">
            ${icon('external', 15)}
            Öppna annons
          </button>
        </div>
        <div class="row" style="gap: 6px;">
          <button type="button" id="detail-bookmark-btn" class="btn ${bookmarked ? 'btn-warn' : 'btn-secondary'} btn-xs" title="${bookmarked ? 'Ta bort från Sparade jobb' : 'Spara annonsen i din favoritlista'}">
            ${icon('star', 13)}
            ${bookmarked ? 'Sparad ★' : 'Spara jobb'}
          </button>
          <button type="button" id="detail-gap-btn" class="btn btn-accent-soft btn-xs" title="Analysera styrkor, saknade krav och bästa vinkeln mot ditt CV med Gemini AI">
            ${icon('target', 13)}
            Matchningsanalys
          </button>
          <button type="button" id="detail-hide-job-btn" class="btn btn-ghost btn-xs" title="Dölj just denna annons permanent">
            ${icon('eyeOff', 13)}
            Dölj jobb
          </button>
          <button type="button" id="detail-block-emp-btn" class="btn btn-ghost btn-xs" style="color: var(--danger-text);" title="Dölj alla annonser från denna arbetsgivare">
            ${icon('ban', 13)}
            Blockera arbetsgivare
          </button>
        </div>
      </div>
    </div>
    <div id="detail-gap-panel" class="hidden"></div>
    ${contactsHtml}
    <div class="detail-body">${escapeHtml(desc || 'Ingen beskrivning tillgänglig.')}</div>
  </div>`;

  $('detail-apply-ai-btn')?.addEventListener('click', () => openAiModal(job, false));
  $('detail-add-queue-btn')?.addEventListener('click', () => addJobToBatchQueue(job));
  $('detail-open-ext-btn')?.addEventListener('click', () => api.openExternal(applyUrl));
  $('detail-bookmark-btn')?.addEventListener('click', async () => {
    const res = bookmarked ? await api.removeBookmarkJob(job.id) : await api.saveBookmarkJob(job);
    if (res?.settings) state.settings = res.settings;
    updateSavedJobsCount();
    renderJobList();
    if (state.showSavedOnly && bookmarked) {
      const rem = getVisibleSearchJobs();
      if (rem.length) selectJob(rem[0].id);
      else detail.innerHTML = '<div class="empty-state"><p>Borttagen från Sparade jobb.</p></div>';
    } else {
      selectJob(job.id);
    }
    showToast(bookmarked ? 'Borttagen från Sparade jobb.' : 'Sparade jobbet i din favoritlista!', 'info');
  });
  $('detail-gap-btn')?.addEventListener('click', async () => {
    const btn = $('detail-gap-btn');
    const panel = $('detail-gap-panel');
    if (!panel) return;
    if (btn) btn.disabled = true;
    panel.className = 'match-analysis-card';
    panel.innerHTML = '<div style="font-size:12.5px;color:var(--text-secondary);">Analyserar annonsen mot ditt matchande CV med Gemini AI...</div>';
    try {
      const a = await api.analyzeJobMatch({ job });
      const matchPills = (a.matchingSkills || [])
        .map((s) => `<span class="badge badge-success" style="font-size:11px;">✓ ${escapeHtml(s)}</span>`)
        .join('');
      const missPills = (a.missingSkills || [])
        .map((s) => `<span class="badge badge-warn" style="font-size:11px;">! ${escapeHtml(s)}</span>`)
        .join('');
      const angleList = (a.angles || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('');
      panel.innerHTML = `
        <div class="row-between">
          <div class="row" style="gap:10px;">
            <div class="score-ring">${a.score}%</div>
            <div>
              <div style="font-weight:700;font-size:13px;">CV-Matchningsanalys (${escapeHtml(a.cvProfileName || 'Standard-CV')})</div>
              <div style="font-size:12px;color:var(--text-secondary);">${escapeHtml(a.summary || '')}</div>
            </div>
          </div>
          <span class="badge badge-neutral" style="font-size:10px;">${escapeHtml(a.model || 'Gemini')}</span>
        </div>
        ${matchPills ? `<div class="row" style="gap:5px;"><strong style="font-size:11.5px;color:var(--success-text);">Matchar:</strong> ${matchPills}</div>` : ''}
        ${missPills ? `<div class="row" style="gap:5px;"><strong style="font-size:11.5px;color:var(--warn-text);">Saknas / Önskas:</strong> ${missPills}</div>` : ''}
        ${angleList ? `<div><div style="font-size:11.5px;font-weight:700;margin-bottom:3px;">Bästa vinklar att lyfta i brevet:</div><ul style="margin:0;padding-left:18px;font-size:12px;color:var(--text-secondary);line-height:1.55;">${angleList}</ul></div>` : ''}
      `;
    } catch (err) {
      panel.innerHTML = `<div class="error-banner">Kunde inte analysera matchning: ${escapeHtml(err.message)}</div>`;
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  detail.querySelectorAll('[data-copy-contact]').forEach((b) => {
    b.addEventListener('click', async () => {
      await copyToClipboard(b.dataset.copyContact);
      showToast(`Kopierade ${b.dataset.copyContact}!`, 'success');
    });
  });
  $('detail-resrobot-btn')?.addEventListener('click', async () => {
    const btn = $('detail-resrobot-btn');
    const pill = $('detail-resrobot-pill');
    const coords = job.workplace_address?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) return;
    if (btn) btn.disabled = true;
    try {
      const trip = await api.fetchResRobotTrip({ destLon: coords[0], destLat: coords[1] });
      if (trip.ok && pill) {
        const lineStr = trip.lines?.length ? ` • ${trip.lines.slice(0, 2).join(' → ')}` : '';
        pill.innerHTML = `<span class="badge badge-success">${icon('bus', 11)} Live: ${trip.mins} min (${trip.changes} byte${trip.changes === 1 ? '' : 'n'}${escapeHtml(lineStr)})</span>`;
        btn?.remove();
      } else {
        showToast(trip.error || 'Ingen förbindelse hittades.', 'warn');
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('detail-eml-btn')?.addEventListener('click', async () => {
    const res = await api.openEmailDraft({ job, coverLetter: state.profile.letter || '' });
    if (res.appliedJobs) {
      state.appliedJobs = res.appliedJobs;
      updateAppliedBadge();
      renderJobList();
    }
    showToast(res.ok ? `E-postutkast öppnat till ${res.to} med ${res.cvName}!` : res.error || 'Kunde inte öppna utkast.', res.ok ? 'success' : 'warn');
  });
  $('detail-gmail-btn')?.addEventListener('click', async () => {
    const res = await api.openGmailDraft({ job, coverLetter: state.profile.letter || '' });
    if (res.appliedJobs) {
      state.appliedJobs = res.appliedJobs;
      updateAppliedBadge();
      renderJobList();
    }
    showToast(res.ok ? `Öppnade Gmail-utkast till ${res.to} (bifoga ditt CV vid behov).` : res.error || 'Fel.', res.ok ? 'success' : 'warn');
  });
  $('detail-hide-job-btn')?.addEventListener('click', async () => {
    const res = await api.hideJob(job.id);
    if (res?.settings) state.settings = res.settings;
    state.jobs = state.jobs.filter((j) => j.id !== job.id);
    renderJobList();
    if (state.jobs.length > 0) selectJob(state.jobs[0].id);
    else detail.innerHTML = '<div class="empty-state"><p>Annonsen doldes.</p></div>';
    showToast('Jobbet doldes.', 'info');
  });
  $('detail-block-emp-btn')?.addEventListener('click', async () => {
    const res = await api.blockEmployer(employer);
    if (res?.settings) state.settings = res.settings;
    const empLower = employer.toLowerCase();
    state.jobs = state.jobs.filter((j) => (j.employer?.name || '').toLowerCase() !== empLower);
    renderJobList();
    if (state.jobs.length > 0) selectJob(state.jobs[0].id);
    else detail.innerHTML = '<div class="empty-state"><p>Arbetsgivaren blockerades.</p></div>';
    showToast(`Blockerade "${employer}" (kan återställas i Inställningar -> Formulär & AI-minne).`, 'info');
  });
}

// ==================== VIEW 1B: JOBB-RADAR (24H) ====================
function updateRadarBadge() {
  const badge = $('nav-radar-count');
  if (!badge) return;
  if (state.radarNewCount > 0) {
    badge.textContent = `+${state.radarNewCount}`;
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

function renderRadarResults() {
  const resultsEl = $('radar-results');
  if (!resultsEl) return;
  if (!state.radarJobs.length) {
    resultsEl.innerHTML = `<div class="card empty-state" style="grid-column: 1 / -1;">
      ${icon('radar', 36)}
      <h3>Inga nya jobb senaste 24 timmarna</h3>
      <p>Alla matchande annonser från de senaste 24 timmarna är redan sökta eller filtrerade. Tips: spara en sökning i Sök jobb för att skräddarsy radarn!</p>
    </div>`;
    return;
  }

  resultsEl.innerHTML = state.radarJobs
    .map((job) => {
      const employer = job.employer?.name || 'Okänd arbetsgivare';
      const city = job.workplace_address?.municipality || job.workplace_address?.region || 'Sverige';
      const isEmailOnly = job._applyMeta?.type === 'email';
      const scoreBadge =
        typeof job._aiScore === 'number'
          ? `<div class="score-ring" title="${escapeHtml(job._aiReason || '')}">${job._aiScore}%</div>`
          : '';

      return `<div class="match-card ${job._isNewRadar ? 'radar-new' : ''}">
        <div>
          <div class="row-between" style="align-items: flex-start; flex-wrap: nowrap;">
            <div>
              <div class="row" style="gap: 6px; margin-bottom: 4px;">
                ${job._isNewRadar ? '<span class="badge badge-success" style="font-size:10px;">NYTT</span>' : ''}
                ${formatMatchedCvBadge(job, { compact: true })}
                ${formatCommuteBadge(job, { compact: true })}
                ${typeof job._distanceKm === 'number' ? `<span class="badge badge-accent" style="font-size:10px;">${job._distanceKm} km</span>` : ''}
                ${job._radarSource ? `<span class="badge badge-neutral" style="font-size:10px;">${escapeHtml(job._radarSource)}</span>` : ''}
                ${isEmailOnly ? '<span class="badge badge-neutral" style="font-size:10px;">E-post</span>' : ''}
              </div>
              <h3 style="margin: 0; font-size: 14.5px; font-weight: 700;">${escapeHtml(job.headline || '')}</h3>
              <div style="font-size: 12px; font-weight: 600; color: var(--accent-text); margin-top: 3px;">
                ${escapeHtml(employer)} • ${escapeHtml(city)}
              </div>
            </div>
            ${scoreBadge}
          </div>
          ${
            job._aiReason
              ? `<p style="margin: 10px 0 0; font-size: 12.5px; color: var(--text-secondary); line-height: 1.5;">${escapeHtml(job._aiReason)}</p>`
              : ''
          }
        </div>
        <div class="row" style="padding-top: 10px; border-top: 1px solid var(--border);">
          <button type="button" data-radar-apply="${escapeHtml(job.id)}" class="btn btn-primary btn-sm">
            ${icon('sparkles', 14)} Ansök med AI
          </button>
          <button type="button" data-radar-ext="${escapeHtml(getJobApplyUrl(job))}" class="btn btn-secondary btn-sm">
            ${icon('external', 14)} Öppna
          </button>
          <button type="button" data-radar-hide="${escapeHtml(job.id)}" class="btn btn-ghost btn-xs" style="margin-left: auto;" title="Dölj jobb">
            ${icon('eyeOff', 13)} Dölj
          </button>
        </div>
      </div>`;
    })
    .join('');

  resultsEl.querySelectorAll('[data-radar-apply]').forEach((b) => {
    b.addEventListener('click', () => {
      const job = state.radarJobs.find((j) => j.id === b.dataset.radarApply);
      if (job) openAiModal(job, false);
    });
  });
  resultsEl.querySelectorAll('[data-radar-ext]').forEach((b) => {
    b.addEventListener('click', () => api.openExternal(b.dataset.radarExt));
  });
  resultsEl.querySelectorAll('[data-radar-hide]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.radarHide;
      const res = await api.hideJob(id);
      if (res?.settings) state.settings = res.settings;
      state.radarJobs = state.radarJobs.filter((j) => j.id !== id);
      state.radarNewCount = state.radarJobs.filter((j) => j._isNewRadar).length;
      updateRadarBadge();
      renderRadarResults();
      showToast('Jobbet doldes.', 'info');
    });
  });
}

async function runRadarScan({ silent = false, notifyOnNew = false } = {}) {
  if (state.radarScanning) return;
  state.radarScanning = true;
  const btn = $('radar-scan-btn');
  const statusEl = $('radar-status');
  if (btn) btn.disabled = true;
  if (statusEl && !silent) statusEl.textContent = 'Skannar de senaste 24 timmarnas jobbannonser...';

  try {
    const res = await api.scanRadar({ scoreWithAi: true });
    state.radarScannedOnce = true;
    state.radarJobs = res.jobs || [];
    state.radarNewCount = res.newCount || 0;
    if (res.settings) state.settings = res.settings;
    if (res.homeCoords) state.homeCoords = res.homeCoords;

    updateRadarBadge();
    renderRadarResults();

    const ts = new Date(res.scannedAt || Date.now()).toLocaleTimeString('sv-SE', {
      hour: '2-digit',
      minute: '2-digit'
    });
    if (statusEl) {
      statusEl.textContent = `Senast skannad kl ${ts} (${res.presetCount || 1} bevakning${(res.presetCount || 1) > 1 ? 'ar' : ''}) — ${state.radarJobs.length} matchande jobb senaste 24h (${state.radarNewCount} helt nya)${res.model ? ` • AI-betyg via ${res.model}` : ''}.`;
    }

    if (notifyOnNew && state.radarNewCount > 0) {
      api
        .notify(
          `PlatsSök AI — ${state.radarNewCount} nya jobb!`,
          `Jobb-radarn hittade ${state.radarNewCount} nya matchande annonser från senaste 24 timmarna.`
        )
        .catch(() => {});
    }
  } catch (err) {
    if (statusEl && !silent) {
      statusEl.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
    }
  } finally {
    state.radarScanning = false;
    if (btn) btn.disabled = false;
  }
}

// ==================== VIEW 2: AI JOBB-AGENT ====================
async function runJobAgent() {
  const statusEl = $('agent-status');
  const resultsEl = $('agent-results');
  const btn = $('run-agent-btn');
  if (btn) btn.disabled = true;
  if (resultsEl) resultsEl.innerHTML = '';
  if (statusEl) statusEl.textContent = 'Hämtar aktuella annonser och analyserar med Gemini AI...';

  try {
    const res = await api.runJobAgent({
      q: $('agent-q')?.value || '',
      region: $('agent-region')?.value || '',
      radiusKm: Number($('agent-radius')?.value || 0) || 0,
      published: $('agent-days')?.value || 'all'
    });

    if (!res.matches?.length) {
      if (statusEl) statusEl.textContent = 'Inga realistiska toppmatchningar hittades med valda filter.';
      return;
    }

    if (statusEl) {
      statusEl.textContent = `Hittade ${res.matches.length} toppmatchningar av ${res.scanned} granskade annonser (${res.model || 'Gemini'}).`;
    }

    resultsEl.innerHTML = res.matches
      .map(
        ({ job, score, reason }) => `<div class="match-card">
          <div>
            <div class="row-between" style="align-items: flex-start; flex-wrap: nowrap;">
              <div>
                <h3 style="margin: 0; font-size: 14.5px; font-weight: 700;">${escapeHtml(job.headline)}</h3>
                <div style="font-size: 12px; font-weight: 600; color: var(--accent-text); margin-top: 3px; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                  <span>${escapeHtml(job.employer?.name || '')} • ${escapeHtml(job.workplace_address?.municipality || '')}</span>
                  ${formatCommuteBadge(job, { compact: true })}
                </div>
              </div>
              <div class="score-ring">${escapeHtml(score)}%</div>
            </div>
            <p style="margin: 10px 0 0; font-size: 12.5px; color: var(--text-secondary); line-height: 1.55;">
              ${escapeHtml(reason)}
            </p>
          </div>
          <div class="row" style="padding-top: 10px; border-top: 1px solid var(--border);">
            <button type="button" data-agent-apply="${escapeHtml(job.id)}" class="btn btn-primary btn-sm">
              ${icon('sparkles', 14)} Ansök med AI
            </button>
            <button type="button" data-agent-ext="${escapeHtml(getJobApplyUrl(job))}" class="btn btn-secondary btn-sm">
              ${icon('external', 14)} Öppna annons
            </button>
          </div>
        </div>`
      )
      .join('');

    resultsEl.querySelectorAll('[data-agent-apply]').forEach((b) => {
      b.addEventListener('click', () => {
        const found = res.matches.find((m) => m.job.id === b.dataset.agentApply);
        if (found) openAiModal(found.job, false);
      });
    });
    resultsEl.querySelectorAll('[data-agent-ext]').forEach((b) => {
      b.addEventListener('click', () => api.openExternal(b.dataset.agentExt));
    });
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ==================== VIEW 3: BATCH AUTO-APPLY STUDIO ====================
function collectAutoConfig() {
  return {
    q: $('auto-q')?.value || '',
    region: $('auto-region')?.value || '',
    radiusKm: Number($('auto-radius')?.value || 0) || 0,
    maxCommuteMin: Number($('auto-commute')?.value || 0) || 0,
    cat: $('auto-cat')?.value || '',
    published: $('auto-published')?.value || 'all',
    limit: Math.max(1, Math.min(20, parseInt($('auto-limit')?.value || '5', 10) || 5)),
    delay: Math.max(1, Math.min(30, parseInt($('auto-delay')?.value || '4', 10) || 4)),
    useAiGate: $('auto-ai-gate')?.checked ?? false,
    minMatchScore: Math.max(30, Math.min(95, parseInt($('auto-min-score')?.value || '70', 10) || 70)),
    realistic: $('auto-realistic')?.checked ?? true,
    skipApplied: $('auto-skip-applied')?.checked ?? true
  };
}

async function saveAutoConfig() {
  const cfg = collectAutoConfig();
  state.settings = await api.saveSettings({ autoConfig: cfg });
  return cfg;
}

async function fetchBatchQueue() {
  const cfg = await saveAutoConfig();
  const res = await api.searchJobs({
    q: cfg.q,
    regions: cfg.region ? [cfg.region] : [],
    radiusKm: cfg.radiusKm,
    maxCommuteMin: cfg.maxCommuteMin,
    categories: cfg.cat ? [cfg.cat] : [],
    published: cfg.published,
    realisticOnly: cfg.realistic,
    limit: 100
  });

  if (res.radiusWarning) showToast(res.radiusWarning, 'warn');

  const appliedSet = new Set(state.appliedJobs.map((a) => a.jobId));
  let queue = res.jobs || [];
  let skippedApplied = 0;
  let skippedEmail = 0;

  if (cfg.skipApplied) {
    const before = queue.length;
    queue = queue.filter((j) => !appliedSet.has(j.id));
    skippedApplied = before - queue.length;

    const beforeEmail = queue.length;
    queue = queue.filter((j) => j._applyMeta?.type !== 'email');
    skippedEmail = beforeEmail - queue.length;
  }

  return {
    cfg,
    totalAds: res.totalAds,
    rawCount: res.rawCount,
    filteredByCv: res.filteredOutCount,
    skippedApplied,
    skippedEmail,
    jobs: queue
  };
}

function renderBatchQueueList(headerBannerHtml = '') {
  const listEl = $('auto-preview-list');
  if (!listEl) return;
  if (!state.batchQueue.length) {
    listEl.innerHTML = '<div style="font-size: 12.5px; color: var(--text-muted);">Ingen förhandsgranskning laddad ännu.</div>';
    return;
  }

  const selectedCount = state.batchQueue.filter((item) => item.checked).length;
  const rowsHtml = state.batchQueue
    .map((item, idx) => {
      const j = item.job;
      const dist = typeof j._distanceKm === 'number' ? ` • ${j._distanceKm} km` : '';
      const scoreBadge =
        typeof item.aiScore === 'number'
          ? `<span class="badge ${item.aiScore >= (collectAutoConfig().minMatchScore || 70) ? 'badge-success' : 'badge-warn'}" style="font-size:10.5px;">${item.aiScore}%</span>`
          : '';
      return `<label class="queue-row ${item.checked ? '' : 'unchecked'}">
        <input type="checkbox" data-queue-idx="${idx}" ${item.checked ? 'checked' : ''}>
        <div style="flex: 1; min-width: 0;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
              <strong>${idx + 1}.</strong> ${escapeHtml(j.headline)} — <span style="color: var(--accent-text);">${escapeHtml(j.employer?.name || '')}</span>
            </div>
            <div class="row" style="gap:5px;flex-shrink:0;">
              ${formatAtsBadge(j)}
              ${formatCommuteBadge(j, { compact: true })}
              ${scoreBadge}
              <span style="color: var(--text-muted); font-size: 11px;">${escapeHtml(j.workplace_address?.municipality || '')}${dist}</span>
            </div>
          </div>
          ${
            item.aiReason
              ? `<div style="font-size: 11.5px; color: var(--text-secondary); margin-top: 3px;">${escapeHtml(item.aiReason)}</div>`
              : ''
          }
        </div>
      </label>`;
    })
    .join('');

  listEl.innerHTML =
    (headerBannerHtml ||
      `<div class="success-banner">Kö redo: <strong>${selectedCount}</strong> av ${state.batchQueue.length} valda jobb kommer att sökas.</div>`) +
    rowsHtml;

  listEl.querySelectorAll('[data-queue-idx]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const i = Number(cb.dataset.queueIdx);
      if (state.batchQueue[i]) {
        state.batchQueue[i].checked = cb.checked;
        cb.closest('.queue-row')?.classList.toggle('unchecked', !cb.checked);
      }
    });
  });
}

function buildBatchScoreMap(scored) {
  if (scored?.error) {
    throw new Error(scored.error);
  }
  const raw = scored?.scores;
  if (Array.isArray(raw)) {
    return new Map(raw.map((s) => [String(s.id), s]));
  }
  if (raw instanceof Map) {
    return new Map(Array.from(raw.entries()).map(([id, val]) => [String(id), { id: String(id), ...val }]));
  }
  if (raw && typeof raw === 'object') {
    return new Map(Object.entries(raw).map(([id, val]) => [String(id), { id: String(id), ...val }]));
  }
  return new Map();
}

async function previewAutoJobs() {
  const listEl = $('auto-preview-list');
  if (!listEl) return;
  state.batchQueueSource = 'filter';
  listEl.innerHTML = '<div style="font-size:12.5px;color:var(--text-secondary);">Söker matchande annonser...</div>';

  try {
    const res = await fetchBatchQueue();
    if (!res.jobs.length) {
      state.batchQueue = [];
      listEl.innerHTML = `<div class="warn-banner stack" style="gap: 10px;">
        <div>Inga nya webbansökningar kvar efter filtrering. Totalt aktiva: <strong>${res.totalAds}</strong> (CV-filter: ${res.filteredByCv}, redan sökta: ${res.skippedApplied}, e-postjobb: ${res.skippedEmail}).</div>
        <div class="row">
          ${res.filteredByCv > 0 ? '<button type="button" id="auto-recover-cv" class="btn btn-secondary btn-xs">Stäng av CV-filter</button>' : ''}
          ${res.cfg.region || res.cfg.radiusKm ? '<button type="button" id="auto-recover-sweden" class="btn btn-secondary btn-xs">Sök i hela Sverige</button>' : ''}
        </div>
      </div>`;
      $('auto-recover-cv')?.addEventListener('click', () => {
        if ($('auto-realistic')) $('auto-realistic').checked = false;
        previewAutoJobs();
      });
      $('auto-recover-sweden')?.addEventListener('click', () => {
        if ($('auto-region')) $('auto-region').value = '';
        if ($('auto-radius')) $('auto-radius').value = '0';
        previewAutoJobs();
      });
      return;
    }

    const slice = res.jobs.slice(0, res.cfg.useAiGate ? Math.min(20, Math.max(res.cfg.limit * 2, 12)) : res.cfg.limit);
    let scoreMap = new Map();
    let aiModel = '';

    if (res.cfg.useAiGate) {
      listEl.innerHTML = `<div style="font-size:12.5px;color:var(--text-secondary);">Betygsätter ${slice.length} annonser mot ditt CV med Gemini AI (gräns ${res.cfg.minMatchScore}%)...</div>`;
      try {
        const scored = await api.scoreBatchJobs(slice);
        aiModel = scored?.model || 'Gemini';
        scoreMap = buildBatchScoreMap(scored);
      } catch (err) {
        showToast(`AI Match-spärr kunde inte köras (${err.message}) — visar kön utan poäng.`, 'warn');
      }
    }

    const orderedSlice =
      scoreMap.size > 0
        ? [...slice].sort((a, b) => {
            const sa = scoreMap.get(String(a.id))?.score ?? -1;
            const sb = scoreMap.get(String(b.id))?.score ?? -1;
            return sb - sa;
          })
        : slice;

    let checkedSoFar = 0;
    state.batchQueue = orderedSlice.map((j) => {
      const s = scoreMap.get(String(j.id));
      const hasScore = typeof s?.score === 'number';
      let checked = true;
      if (res.cfg.useAiGate && hasScore) {
        checked = s.score >= res.cfg.minMatchScore && checkedSoFar < res.cfg.limit;
      } else {
        checked = checkedSoFar < res.cfg.limit;
      }
      if (checked) checkedSoFar++;
      return {
        job: j,
        checked,
        aiScore: hasScore ? s.score : null,
        aiReason: s?.reason || ''
      };
    });

    const selectedCount = state.batchQueue.filter((x) => x.checked).length;
    const banner = res.cfg.useAiGate && scoreMap.size
      ? `<div class="success-banner">AI Match-spärr (${escapeHtml(aiModel)}, ≥${res.cfg.minMatchScore}%): <strong>${selectedCount}</strong> av ${state.batchQueue.length} jobb ikryssade. Bocka i/ur fritt innan start.</div>`
      : `<div class="success-banner">Hittade ${res.jobs.length} nya webbjobb av ${res.totalAds} aktiva (<strong>${selectedCount}</strong> valda i kön):</div>`;
    renderBatchQueueList(banner);
  } catch (err) {
    listEl.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  }
}

function appendAutoLog(msg) {
  const el = $('auto-log');
  if (!el) return;
  const ts = new Date().toLocaleTimeString('sv-SE');
  el.textContent += `[${ts}] ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}

async function runBatchAutoApplications() {
  if (state.autoRunning) return;
  if (!state.engineReady) {
    showToast('Ingen kompatibel webbläsarmotor hittades. Kontrollera Profil & Inställningar -> Motor.', 'error');
    return;
  }

  state.autoRunning = true;
  state.autoStopRequested = false;
  $('auto-start-btn')?.classList.add('hidden');
  $('auto-stop-btn')?.classList.remove('hidden');
  if ($('auto-log')) $('auto-log').textContent = '';

  let sentOk = 0;
  let failedCount = 0;

  try {
    const cfg = await saveAutoConfig();
    let queue = [];

    if (state.batchQueue.length > 0) {
      queue = state.batchQueue.filter((item) => item.checked).map((item) => item.job);
      if (state.batchQueueSource === 'radar') {
        appendAutoLog(`Använder ${queue.length} valda jobb från Jobb-radarn...`);
      } else {
        appendAutoLog(`Använder ${queue.length} valda jobb från förhandsgranskningen...`);
      }
    } else {
      const res = await fetchBatchQueue();
      let candidates = res.jobs;
      if (cfg.useAiGate && candidates.length > 0) {
        const pool = candidates.slice(0, Math.min(20, Math.max(cfg.limit * 2, 12)));
        appendAutoLog(`Kör AI Match-spärr (≥${cfg.minMatchScore}%) på ${pool.length} annonser...`);
        try {
          const scored = await api.scoreBatchJobs(pool);
          const map = buildBatchScoreMap(scored);
          candidates = pool
            .filter((j) => {
              const s = map.get(String(j.id));
              return !s || s.score >= cfg.minMatchScore;
            })
            .sort((a, b) => (map.get(String(b.id))?.score ?? -1) - (map.get(String(a.id))?.score ?? -1));
          appendAutoLog(`AI Match-spärr godkände ${candidates.length} av ${pool.length} annonser.`);
        } catch (err) {
          appendAutoLog(`Obs: AI Match-spärr misslyckades (${err.message}), fortsätter utan poänggräns.`);
        }
      }
      queue = candidates.slice(0, cfg.limit);
    }

    if (!queue.length) {
      appendAutoLog('Inga valda webbjobb i kön. Klicka "Förhandsgranska kö" och bocka i minst ett jobb.');
      return;
    }

    appendAutoLog(`Startar Auto-Ansökan (tyst bakgrundsläge) för ${queue.length} jobb (paus ${cfg.delay}s)...`);

    for (let i = 0; i < queue.length; i++) {
      if (state.autoStopRequested) {
        appendAutoLog('Stoppad av användaren.');
        break;
      }

      const job = queue[i];
      const tag = `(${i + 1}/${queue.length})`;
      appendAutoLog(`${tag} Skräddarsyr brev med Gemini för ${job.headline} (${job.employer?.name || ''})...`);
      const letterRes = await api.tailorCoverLetter(job);
      if (!letterRes.tailored) {
        appendAutoLog(`${tag} Obs: Gemini svarade inte (${letterRes.error}), använder standardbrev.`);
      }

      if (state.autoStopRequested) break;

      appendAutoLog(`${tag} Startar lokal Playwright-bot...`);
      const applyRes = await api.runSingleAutoApply({
        job,
        coverLetter: letterRes.text,
        forceHeadless: !state.settings.showBrowser
      });

      state.appliedJobs = applyRes.appliedJobs || state.appliedJobs;
      updateAppliedBadge();
      renderJobList();

      if (applyRes.ok) {
        sentOk++;
        appendAutoLog(`${tag} KLAR — ${applyRes.statusLabel}`);
      } else {
        failedCount++;
        appendAutoLog(`${tag} EJ SKICKAD — ${applyRes.statusLabel}: ${applyRes.errorReason}`);
      }

      if (i < queue.length - 1 && !state.autoStopRequested) {
        appendAutoLog(`Pausar ${cfg.delay}s innan nästa ansökan...`);
        await new Promise((r) => setTimeout(r, cfg.delay * 1000));
      }
    }

    state.batchQueue = [];
    state.batchQueueSource = 'filter';
    appendAutoLog(`Färdig! Skickade: ${sentOk} | Misslyckades/Åtgärd: ${failedCount}. Se detaljer i Sökta jobb.`);
    api.notify('PlatsSök AI — Auto-Ansökan klar', `Skickade: ${sentOk}, Åtgärd krävs: ${failedCount}`).catch(() => {});
  } catch (err) {
    appendAutoLog(`FEL: ${err.message}`);
  } finally {
    state.autoRunning = false;
    $('auto-start-btn')?.classList.remove('hidden');
    $('auto-stop-btn')?.classList.add('hidden');
  }
}

// ==================== VIEW 4: APPLIED HISTORY ====================
function updateAppliedBadge() {
  if ($('nav-applied-count')) $('nav-applied-count').textContent = String(state.appliedJobs.length);
}

function populateAppliedCsvMonths() {
  const sel = $('applied-csv-month');
  if (!sel) return;
  const prev = sel.value;
  const months = [...new Set(
    state.appliedJobs
      .map((x) => String(x.appliedAt || '').slice(0, 7))
      .filter((m) => /^\d{4}-\d{2}$/.test(m))
  )].sort((a, b) => b.localeCompare(a));
  sel.innerHTML =
    '<option value="">CSV: Alla månader</option>' +
    months.map((m) => `<option value="${escapeHtml(m)}">CSV: ${escapeHtml(m)}</option>`).join('');
  if (prev && months.includes(prev)) sel.value = prev;
}

function renderAppliedJobs() {
  updateAppliedBadge();
  populateAppliedCsvMonths();
  const statsEl = $('applied-stats');
  const listEl = $('applied-list');
  if (!listEl) return;

  const total = state.appliedJobs.length;
  const sent = state.appliedJobs.filter((x) => isSuccessStatus(x.status)).length;
  const pendingTests = state.appliedJobs.filter((x) => x.pendingTest || x.stage === 'test_pending').length;
  const interviews = state.appliedJobs.filter((x) => x.stage === 'interview' || x.stage === 'offer').length;
  const failed = state.appliedJobs.filter((x) => !isSuccessStatus(x.status)).length;
  const rate = total ? Math.round((sent / total) * 100) : 0;

  if (statsEl) {
    statsEl.innerHTML = `
      <div class="stat-card">
        <div class="stat-label">Skickade / Totalt</div>
        <div class="stat-value" style="color: var(--success-text);">${sent} <span style="font-size:14px;color:var(--text-muted);font-weight:600;">/ ${total} (${rate}%)</span></div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Test väntar</div>
        <div class="stat-value" style="color: ${pendingTests ? 'var(--warn-text)' : 'var(--text-primary)'};">${pendingTests}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Intervju / Erbjudande</div>
        <div class="stat-value" style="color: var(--accent-text);">${interviews}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Misslyckades / Åtgärd</div>
        <div class="stat-value" style="color: ${failed ? 'var(--danger-text)' : 'var(--text-muted)'};">${failed}</div>
      </div>
    `;
  }

  // Compact Analytics Breakdown (7d / 30d + breakdown per CV profile)
  const analyticsEl = $('applied-analytics-card');
  if (analyticsEl) {
    if (!total) {
      analyticsEl.classList.add('hidden');
    } else {
      const now = Date.now();
      const last7 = state.appliedJobs.filter((x) => isSuccessStatus(x.status) && now - new Date(x.appliedAt || 0).getTime() <= 7 * 86400000).length;
      const last30 = state.appliedJobs.filter((x) => isSuccessStatus(x.status) && now - new Date(x.appliedAt || 0).getTime() <= 30 * 86400000).length;
      const byProfile = new Map();
      for (const x of state.appliedJobs) {
        if (!isSuccessStatus(x.status)) continue;
        const name = x.cvProfileName || 'Standard-CV';
        const cur = byProfile.get(name) || { sent: 0, interviews: 0 };
        cur.sent++;
        if (x.stage === 'interview' || x.stage === 'offer') cur.interviews++;
        byProfile.set(name, cur);
      }
      const trackPills = [...byProfile.entries()]
        .map(
          ([name, st]) =>
            `<span class="badge badge-neutral" style="font-size:11px;">${escapeHtml(name)}: <strong>${st.sent}</strong> skickade${st.interviews ? ` (${st.interviews} intervju)` : ''}</span>`
        )
        .join('');
      const dueFollowUps = state.appliedJobs.filter((x) => {
        if (!isSuccessStatus(x.status) || (x.stage && x.stage !== 'applied')) return false;
        const days = Math.floor((now - new Date(x.appliedAt || 0).getTime()) / 86400000);
        return days >= 7;
      }).length;
      analyticsEl.classList.remove('hidden');
      analyticsEl.innerHTML = `
        <div class="row" style="gap: 12px;">
          <span style="font-weight:700;display:inline-flex;align-items:center;gap:5px;">${icon('barChart', 14)} Aktivitet:</span>
          <span>Senaste 7 d: <strong>${last7}</strong></span>
          <span>Senaste 30 d: <strong>${last30}</strong></span>
          ${dueFollowUps ? `<span class="badge badge-warn" style="font-size:11px;">${dueFollowUps} redo för uppföljning (7+ d)</span>` : ''}
        </div>
        <div class="row" style="gap: 6px;">${trackPills}</div>
      `;
    }
  }

  const q = String(state.appliedSearchQuery || '').trim().toLowerCase();
  let items = [...state.appliedJobs];
  if (state.appliedFilter === 'sent') items = items.filter((x) => isSuccessStatus(x.status));
  else if (state.appliedFilter === 'test_pending') items = items.filter((x) => x.pendingTest || x.stage === 'test_pending');
  else if (state.appliedFilter === 'interview') items = items.filter((x) => x.stage === 'interview' || x.stage === 'offer');
  else if (state.appliedFilter === 'failed') items = items.filter((x) => !isSuccessStatus(x.status) && x.status !== 'manual');
  else if (state.appliedFilter === 'manual') items = items.filter((x) => x.status === 'manual');

  if (q) {
    items = items.filter((x) =>
      `${x.headline || ''} ${x.employer || ''} ${x.municipality || ''} ${x.notes || ''}`.toLowerCase().includes(q)
    );
  }

  if (!items.length) {
    listEl.innerHTML = `<div class="card empty-state">
      ${icon('clipboard', 34)}
      <h3>Inga ansökningar i denna vy</h3>
      <p>${q ? 'Ingen ansökan matchade din sökning.' : 'Skicka din första ansökan från Sök jobb eller Auto-Ansökan så loggas resultat och skärmdumpar här.'}</p>
    </div>`;
    return;
  }

  listEl.innerHTML = items
    .map((item) => {
      const ok = isSuccessStatus(item.status);
      const badgeCls = ok ? 'badge-success' : item.status === 'manual' ? 'badge-warn' : 'badge-danger';
      const unanswered = Array.isArray(item.unansweredQuestions) ? item.unansweredQuestions : [];
      const curStage = item.stage || (item.pendingTest ? 'test_pending' : 'applied');
      const daysSince = Math.floor((Date.now() - new Date(item.appliedAt || 0).getTime()) / 86400000);
      const followUpDue = ok && curStage === 'applied' && daysSince >= 7;
      const contacts = Array.isArray(item.contacts) ? item.contacts.filter((c) => c && (c.name || c.email || c.telephone)) : [];
      const stageOptsHtml = STAGE_OPTIONS.map(
        (opt) => `<option value="${opt.value}" ${curStage === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
      ).join('');

      return `<div class="applied-item">
        <div class="row-between" style="align-items: flex-start;">
          <div>
            <h3 style="margin: 0; font-size: 14.5px; font-weight: 700;">${escapeHtml(item.headline || 'Jobbannons')}</h3>
            <div style="font-size: 12px; color: var(--text-secondary); margin-top: 2px;">
              <strong style="color: var(--accent-text);">${escapeHtml(item.employer || '')}</strong>${item.municipality ? ` • ${escapeHtml(item.municipality)}` : ''} • ${escapeHtml(formatDateSv(item.appliedAt))}${item.cvProfileName && item.cvProfileName !== 'Standard-CV' ? ` • CV: ${escapeHtml(item.cvProfileName)}` : ''}
            </div>
            ${
              contacts.length
                ? `<div class="row" style="gap: 8px; margin-top: 4px; font-size: 11.5px; color: var(--text-secondary);">
                    ${icon('user', 12)}
                    ${contacts
                      .slice(0, 2)
                      .map((c) => [c.name, c.email, c.telephone].filter(Boolean).map(escapeHtml).join(' • '))
                      .join(' | ')}
                  </div>`
                : ''
            }
          </div>
          <div class="row" style="gap: 6px;">
            ${followUpDue ? `<span class="badge badge-warn" title="Över 7 dagar sedan ansökan — ett kort uppföljningsmejl kan göra stor skillnad">Följ upp (${daysSince} d)</span>` : ''}
            <select class="stage-select stage-${escapeHtml(curStage)}" data-stage-id="${escapeHtml(item.jobId)}" title="Uppdatera status i rekryteringsprocessen">
              ${stageOptsHtml}
            </select>
            <span class="badge ${badgeCls}">${escapeHtml(item.statusLabel || (ok ? 'Skickad' : 'Ej skickad'))}</span>
          </div>
        </div>

        ${
          item.pendingTest || curStage === 'test_pending'
            ? `<div class="warn-banner row-between" style="gap: 8px;">
                <div><strong>Test / utvärdering väntar:</strong> Kontrollera din e-post eller arbetsgivarens kandidatprofil och genomför testet så din ansökan granskas.</div>
                ${
                  item.pendingTestUrl || item.url
                    ? `<button type="button" data-open-ext="${escapeHtml(item.pendingTestUrl || item.url)}" class="btn btn-secondary btn-xs">Öppna test / portal</button>`
                    : ''
                }
              </div>`
            : ''
        }

        ${item.errorReason ? `<div class="error-banner">${escapeHtml(item.errorReason)}</div>` : ''}

        ${
          unanswered.length
            ? `<div class="sub-panel warn stack" style="gap: 8px;">
                <div style="font-size: 11.5px; font-weight: 700;">Frågor boten behövde hjälp med — klicka på ett alternativ eller skriv ditt svar till AI-minnet:</div>
                ${unanswered
                  .slice(0, 5)
                  .map((rawQ, qi) => {
                    const qObj = typeof rawQ === 'string' ? { question: rawQ, options: [], reason: '' } : rawQ;
                    const qText = qObj.question || '';
                    const opts = Array.isArray(qObj.options) ? qObj.options : [];
                    return `<div class="stack" style="gap: 5px;">
                      <div style="font-size: 11.5px; font-weight: 600;">${escapeHtml(qText)}</div>
                      ${
                        opts.length
                          ? `<div class="row" style="gap: 5px;">
                              ${opts
                                .slice(0, 6)
                                .map(
                                  (opt) => `<button type="button" data-quick-learn-q="${escapeHtml(qText)}" data-quick-learn-a="${escapeHtml(opt)}" class="btn btn-secondary btn-xs">${escapeHtml(opt)}</button>`
                                )
                                .join('')}
                            </div>`
                          : ''
                      }
                      <div class="row" style="gap: 6px;">
                        <input type="text" id="learn-${escapeHtml(item.jobId)}-${qi}" class="input" style="flex: 1; padding: 6px 10px; font-size: 12px;" placeholder="Eget svar på frågan ovan...">
                        <button type="button" data-save-learn="${escapeHtml(item.jobId)}-${qi}" data-learn-q="${escapeHtml(qText)}" class="btn btn-primary btn-xs">Spara svar</button>
                      </div>
                    </div>`;
                  })
                  .join('')}
              </div>`
            : ''
        }

        <div class="applied-note-row">
          <input type="text" class="applied-note-input" data-note-id="${escapeHtml(item.jobId)}" value="${escapeHtml(item.notes || '')}" placeholder="Egna anteckningar (t.ex. intervjutid, kontaktperson, lön, genomfört test)...">
          <button type="button" data-save-note="${escapeHtml(item.jobId)}" class="btn btn-ghost btn-xs">Spara notis</button>
        </div>

        <div class="row">
          <button type="button" data-snap-id="${escapeHtml(item.jobId)}" class="btn btn-secondary btn-xs">
            ${icon('eye', 13)} Visa bild &amp; logg
          </button>
          <button type="button" data-prep-id="${escapeHtml(item.jobId)}" class="btn btn-accent-soft btn-xs" title="Generera skräddarsydd intervjuförberedelse med Gemini AI">
            ${icon('messageSquare', 13)} ${item.interviewPrep ? 'Visa intervjuguide' : 'Intervjuförberedelse'}
          </button>
          ${
            ok
              ? `<button type="button" data-followup-id="${escapeHtml(item.jobId)}" class="btn ${followUpDue ? 'btn-warn' : 'btn-secondary'} btn-xs" title="Skapa ett kort, trevligt uppföljningsmejl med Gemini AI">
                  ${icon('mail', 13)} Uppföljningsmejl
                </button>`
              : ''
          }
          <button type="button" data-retry-bg="${escapeHtml(item.jobId)}" class="btn btn-secondary btn-xs">
            ${icon('refresh', 13)} Försök igen
          </button>
          <button type="button" data-retry-vis="${escapeHtml(item.jobId)}" class="btn btn-secondary btn-xs">
            ${icon('eye', 13)} Kör synligt
          </button>
          ${
            !ok
              ? `<button type="button" data-handover-id="${escapeHtml(item.jobId)}" class="btn btn-secondary btn-xs" title="Förifyller formuläret i ett öppet fönster utan tidsgräns så du kan slutföra själv">
                  ${icon('hand', 13)} Fyll i &amp; låt mig slutföra
                </button>
                <button type="button" data-report-issue="${escapeHtml(item.jobId)}" class="btn btn-danger-soft btn-xs">
                  ${icon('bug', 13)} Rapportera till Antigravity
                </button>`
              : ''
          }
          ${item.issueReportPath && !ok ? `<span class="badge badge-neutral" style="font-size:10px;">I Antigravity-inkorg</span>` : ''}
          ${item.url ? `<button type="button" data-open-ext="${escapeHtml(item.url)}" class="btn btn-ghost btn-xs">${icon('external', 13)} Öppna</button>` : ''}
          <button type="button" data-del-applied="${escapeHtml(item.jobId)}" class="btn btn-danger-soft btn-xs" style="margin-left: auto;">
            ${icon('trash', 13)}
          </button>
        </div>
      </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-stage-id]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const stage = sel.value;
      state.appliedJobs = await api.updateAppliedJobMeta({ jobId: sel.dataset.stageId, stage });
      renderAppliedJobs();
      renderJobList();
    });
  });
  const persistNote = async (jobId) => {
    const inp = listEl.querySelector(`[data-note-id="${CSS.escape(jobId)}"]`);
    if (!inp) return;
    state.appliedJobs = await api.updateAppliedJobMeta({ jobId, notes: inp.value.trim() });
    showToast('Anteckning sparad!', 'success');
  };
  listEl.querySelectorAll('[data-save-note]').forEach((b) => {
    b.addEventListener('click', () => persistNote(b.dataset.saveNote));
  });
  listEl.querySelectorAll('[data-note-id]').forEach((inp) => {
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        persistNote(inp.dataset.noteId);
      }
    });
  });

  listEl.querySelectorAll('[data-snap-id]').forEach((b) => b.addEventListener('click', () => openSnapshotModal(b.dataset.snapId)));
  listEl.querySelectorAll('[data-prep-id]').forEach((b) => b.addEventListener('click', () => openInterviewPrepModal(b.dataset.prepId, false)));
  listEl.querySelectorAll('[data-followup-id]').forEach((b) => b.addEventListener('click', () => openFollowUpModal(b.dataset.followupId)));
  listEl.querySelectorAll('[data-retry-bg]').forEach((b) => b.addEventListener('click', () => retryAppliedJob(b.dataset.retryBg, false, false)));
  listEl.querySelectorAll('[data-retry-vis]').forEach((b) => b.addEventListener('click', () => retryAppliedJob(b.dataset.retryVis, true, false)));
  listEl.querySelectorAll('[data-handover-id]').forEach((b) => b.addEventListener('click', () => retryAppliedJob(b.dataset.handoverId, true, true)));
  listEl.querySelectorAll('[data-open-ext]').forEach((b) => b.addEventListener('click', () => api.openExternal(b.dataset.openExt)));
  listEl.querySelectorAll('[data-del-applied]').forEach((b) => {
    b.addEventListener('click', async () => {
      state.appliedJobs = await api.deleteAppliedJob(b.dataset.delApplied);
      renderAppliedJobs();
      renderJobList();
    });
  });
  listEl.querySelectorAll('[data-save-learn]').forEach((b) => {
    b.addEventListener('click', async () => {
      const inp = $(`learn-${b.dataset.saveLearn}`);
      const ans = inp?.value?.trim();
      if (!ans) return showToast('Skriv in ett svar först.', 'warn');
      await addCustomQA(b.dataset.learnQ, ans);
      showToast('Sparat till AI-minne!', 'success');
    });
  });
  listEl.querySelectorAll('[data-quick-learn-q]').forEach((b) => {
    b.addEventListener('click', async () => {
      await addCustomQA(b.dataset.quickLearnQ, b.dataset.quickLearnA);
      showToast(`Sparade "${b.dataset.quickLearnA}" till AI-minne!`, 'success');
    });
  });
  listEl.querySelectorAll('[data-report-issue]').forEach((b) => {
    b.addEventListener('click', () => handleReportIssueToAntigravity(b.dataset.reportIssue));
  });
}

async function openInterviewPrepModal(jobId, forceRegenerate = false) {
  const item = state.appliedJobs.find((x) => String(x.jobId) === String(jobId));
  if (!item) return;

  $('snap-title').textContent = `Intervjuförberedelse: ${item.headline || 'Tjänst'}`;
  $('snap-sub').textContent = `${item.employer || ''}${item.municipality ? ` • ${item.municipality}` : ''}`;
  $('snap-body').innerHTML = `<div class="info-banner">Skapar skräddarsydd intervjuguide med Gemini AI utifrån annonsen, ditt skickade brev och ditt CV...</div>`;
  $('snapshot-modal')?.classList.remove('hidden');

  try {
    const res = await api.generateInterviewPrep({ jobId, forceRegenerate });
    if (res.appliedJobs) {
      state.appliedJobs = res.appliedJobs;
      if (state.activeView === 'applied') renderAppliedJobs();
    }
    const prepText = res.prepText || '';
    $('snap-body').innerHTML = `
      <div class="row-between">
        <span class="badge badge-accent">${res.cached ? 'Sparad intervjuguide' : `Skapad med ${escapeHtml(res.model || 'Gemini')}`}</span>
        <div class="row" style="gap: 6px;">
          <button type="button" id="prep-copy-btn" class="btn btn-secondary btn-xs">${icon('copy', 13)} Kopiera guide</button>
          <button type="button" id="prep-regen-btn" class="btn btn-accent-soft btn-xs">${icon('refresh', 13)} Generera om</button>
        </div>
      </div>
      <pre class="prep-sheet">${escapeHtml(prepText)}</pre>
    `;
    $('prep-copy-btn')?.addEventListener('click', async () => {
      const ok = await copyToClipboard(prepText);
      showToast(ok ? 'Intervjuguiden kopierades!' : 'Kunde inte kopiera.', ok ? 'success' : 'warn');
    });
    $('prep-regen-btn')?.addEventListener('click', () => openInterviewPrepModal(jobId, true));
  } catch (err) {
    $('snap-body').innerHTML = `<div class="error-banner">Kunde inte skapa intervjuförberedelse: ${escapeHtml(err.message)}</div>`;
  }
}

async function openFollowUpModal(jobId) {
  const item = state.appliedJobs.find((x) => String(x.jobId) === String(jobId));
  if (!item) return;

  $('snap-title').textContent = `Uppföljningsmejl: ${item.headline || 'Ansökan'}`;
  $('snap-sub').textContent = `${item.employer || ''} • Skickad ${formatDateSv(item.appliedAt)}`;
  $('snap-body').innerHTML = `<div class="info-banner">Skriver ett kort och trevligt uppföljningsmejl med Gemini AI...</div>`;
  $('snapshot-modal')?.classList.remove('hidden');

  try {
    const res = await api.generateFollowUpEmail(jobId);
    $('snap-body').innerHTML = `
      <div class="stack" style="gap: 10px;">
        <div class="grid-2">
          <div>
            <label for="fu-to" class="field-label">Mottagare (e-post)</label>
            <input type="email" id="fu-to" class="input" value="${escapeHtml(res.to || '')}" placeholder="rekryterare@example.se">
          </div>
          <div>
            <label for="fu-subject" class="field-label">Ämnesrad</label>
            <input type="text" id="fu-subject" class="input" value="${escapeHtml(res.subject || '')}">
          </div>
        </div>
        <div>
          <label for="fu-body" class="field-label">Meddelande (${escapeHtml(res.model || 'Gemini')})</label>
          <textarea id="fu-body" rows="8" class="textarea">${escapeHtml(res.body || '')}</textarea>
        </div>
        <div class="row" style="justify-content: flex-end; gap: 8px;">
          <button type="button" id="fu-copy-btn" class="btn btn-secondary btn-sm">${icon('copy', 14)} Kopiera text</button>
          <button type="button" id="fu-eml-btn" class="btn btn-secondary btn-sm">${icon('mail', 14)} Öppna .eml-utkast</button>
          <button type="button" id="fu-gmail-btn" class="btn btn-success btn-sm">${icon('external', 14)} Öppna i Gmail</button>
        </div>
      </div>
    `;
    $('fu-copy-btn')?.addEventListener('click', async () => {
      const ok = await copyToClipboard($('fu-body')?.value || '');
      showToast(ok ? 'Uppföljningsmejlet kopierades!' : 'Kunde inte kopiera.', ok ? 'success' : 'warn');
    });
    const sendFollowUp = async (mode) => {
      const out = await api.openFollowUpEmail({
        jobId,
        to: $('fu-to')?.value || '',
        subject: $('fu-subject')?.value || '',
        body: $('fu-body')?.value || '',
        mode
      });
      if (out?.appliedJobs) {
        state.appliedJobs = out.appliedJobs;
        renderAppliedJobs();
      }
      showToast(out?.ok ? `Uppföljningsmejl öppnat (${mode === 'eml' ? '.eml' : 'Gmail'})!` : out?.error || 'Fel.', out?.ok ? 'success' : 'warn');
    };
    $('fu-gmail-btn')?.addEventListener('click', () => sendFollowUp('gmail'));
    $('fu-eml-btn')?.addEventListener('click', () => sendFollowUp('eml'));
  } catch (err) {
    $('snap-body').innerHTML = `<div class="error-banner">Kunde inte skapa uppföljningsmejl: ${escapeHtml(err.message)}</div>`;
  }
}

async function openSnapshotModal(jobId) {
  const item = state.appliedJobs.find((x) => x.jobId === jobId);
  if (!item) return;

  $('snap-title').textContent = item.headline || 'Ansökningsdetaljer';
  $('snap-sub').textContent = `${item.employer || ''} • ${item.statusLabel || ''}`;
  $('snap-body').innerHTML = '<div style="font-size:12.5px;color:var(--text-secondary);">Laddar skärmdump &amp; logg...</div>';
  $('snapshot-modal')?.classList.remove('hidden');

  const screenshotBase64 = await api.getScreenshot(jobId).catch(() => '');
  const stepsHtml = (item.steps || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('');

  $('snap-body').innerHTML = `
    ${item.errorReason ? `<div class="error-banner">${escapeHtml(item.errorReason)}</div>` : ''}
    ${
      screenshotBase64
        ? `<div>
            <div class="field-label">Skärmdump från boten</div>
            <img src="data:image/jpeg;base64,${screenshotBase64}" alt="Skärmdump" style="width:100%;border-radius:12px;border:1px solid var(--border);">
          </div>`
        : ''
    }
    ${
      stepsHtml
        ? `<div>
            <div class="field-label">Utförda steg</div>
            <ul style="margin: 4px 0 0; padding-left: 20px; font-size: 12.5px; color: var(--text-secondary); line-height: 1.6;">${stepsHtml}</ul>
          </div>`
        : ''
    }
    <div>
      <div class="field-label">Personligt brev</div>
      <pre class="sub-panel" style="margin:0;white-space:pre-wrap;font-family:inherit;font-size:12.5px;color:var(--text-secondary);">${escapeHtml(item.coverLetter || '')}</pre>
    </div>
  `;
}

async function retryAppliedJob(jobId, showBrowser, handover = false) {
  const item = state.appliedJobs.find((x) => x.jobId === jobId);
  if (!item) return;
  showToast(
    handover
      ? `Förifyller ${item.headline} — fönstret lämnas öppet tills du slutfört...`
      : `Kör om ansökan för ${item.headline}...`,
    'info'
  );
  const fakeJob = {
    id: item.jobId,
    headline: item.headline,
    employer: { name: item.employer },
    webpage_url: item.url,
    application_details: { url: item.url }
  };
  const res = await api.runSingleAutoApply({
    job: fakeJob,
    coverLetter: item.coverLetter || state.profile.letter,
    forceShowBrowser: showBrowser,
    forceHeadless: !showBrowser,
    handover
  });
  state.appliedJobs = res.appliedJobs || state.appliedJobs;
  renderAppliedJobs();
  showToast(
    res.ok || res.handoverCompleted
      ? `${res.statusLabel}: ${item.headline}`
      : `${res.statusLabel}: ${res.errorReason}`,
    res.ok ? 'success' : res.handoverCompleted ? 'info' : 'warn'
  );
}

async function retryAllFailedJobs() {
  if (state.retryingFailed) return;
  // Only retry actual failed bot runs (skip manual BankID/CAPTCHA jobs that require user handover)
  const failed = state.appliedJobs.filter((x) => !isSuccessStatus(x.status) && x.status !== 'manual');
  const skippedManual = state.appliedJobs.filter((x) => x.status === 'manual').length;
  if (!failed.length) {
    return showToast(
      skippedManual > 0
        ? `Inga automatiska fel att köra om (${skippedManual} jobb kräver Manuell / Handover under fliken "Manuell / BankID").`
        : 'Inga misslyckade ansökningar att köra om.',
      'info'
    );
  }
  if (!state.engineReady) return showToast('Webbläsarmotorn är inte redo.', 'error');

  state.retryingFailed = true;
  state.stopRetryFailed = false;
  $('retry-all-failed-btn')?.classList.add('hidden');
  $('stop-retry-failed-btn')?.classList.remove('hidden');

  showToast(
    `Kör om ${failed.length} misslyckade ansökningar${skippedManual ? ` (hoppar över ${skippedManual} manuella/BankID)` : ''}...`,
    'info'
  );
  try {
    for (const item of failed) {
      if (state.stopRetryFailed) {
        showToast('Omkörning stoppad av användaren.', 'warn');
        break;
      }
      await retryAppliedJob(item.jobId, false);
      if (!state.stopRetryFailed) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    if (!state.stopRetryFailed) showToast('Klar med omkörning!', 'success');
  } finally {
    state.retryingFailed = false;
    state.stopRetryFailed = false;
    $('retry-all-failed-btn')?.classList.remove('hidden');
    $('stop-retry-failed-btn')?.classList.add('hidden');
  }
}

// ==================== VIEW 5: SETTINGS & PROFILE ====================
function updateCvStatusUI() {
  const el = $('cv-file-status');
  if (!el || !state.cv) return;
  el.textContent = `Aktivt CV: ${state.cv.name} (${state.cv.sizeKb} KB) — ${
    state.cv.isDefault ? 'Genererad från CV-text (åäö + radbrytning)' : 'Egen uppladdad PDF'
  }`;
}

function loadSettingsForm() {
  const p = state.profile || {};
  const s = state.settings || {};
  const setVal = (id, v) => { const el = $(id); if (el) el.value = v ?? ''; };
  const setChk = (id, v) => { const el = $(id); if (el) el.checked = !!v; };

  setVal('prof-name', p.name);
  setVal('prof-email', p.email);
  setVal('prof-phone', p.phone);
  setVal('prof-city', p.city);
  setVal('prof-postal', p.postalCode);
  setVal('prof-address', p.address);
  setVal('prof-link', p.link);
  setVal('prof-tone', p.tone);
  setVal('prof-lang', p.lang);
  setVal('prof-apikey', p.apiKey);
  setVal('prof-trafiklab-key', p.trafiklabApiKey);
  setVal('prof-cv-summary', p.cvSummary);
  setVal('prof-letter', p.letter);
  setVal('prof-notes', p.notes);

  setVal('fact-salutation', p.salutation);
  setVal('fact-source', p.source);
  setVal('fact-visibility', p.visibility);
  setVal('fact-age', p.age);
  setVal('fact-license', p.license);
  setVal('fact-forklift', p.forklift);
  setVal('fact-workpermit', p.workPermit);
  setVal('fact-salary', p.salary);
  setVal('fact-start', p.startDate);

  setVal('prof-axfood-email', p.axfoodEmail);
  setVal('prof-axfood-password', p.axfoodPassword);
  setVal('ax-worked-before', p.axfoodWorkedBefore);
  setVal('ax-working-now', p.axfoodWorkingNow);
  setVal('ax-pid-country', p.personalIdCountry);
  setVal('ax-pid-type', p.personalIdType);
  setVal('ax-pid-number', p.personalNumber);
  setVal('ax-sales-exp', p.salesServiceExp);
  setVal('ax-grocery-exp', p.groceryExp);

  setChk('ax-shift-early', p.shiftEarlyMorning !== 'Nej');
  setChk('ax-shift-day', p.shiftDaytime !== 'Nej');
  setChk('ax-shift-evening', p.shiftEvening !== 'Nej');
  setChk('ax-shift-weekend', p.shiftWeekend !== 'Nej');

  setChk('admin-auto-submit-toggle', s.autoSubmit !== false);
  setChk('admin-show-browser-toggle', !!s.showBrowser);
  setChk('admin-auto-report-toggle', s.autoReportIssues !== false);
  setChk('admin-tray-toggle', !!s.minimizeToTray);
  setChk('admin-autostart-toggle', !!s.startAtLogin);

  const ac = s.autoConfig || {};
  setVal('auto-q', ac.q || '');
  setVal('auto-region', ac.region ?? DEFAULT_REGION_ID);
  setVal('auto-radius', String(ac.radiusKm || 0));
  setVal('auto-commute', String(ac.maxCommuteMin || 0));
  setVal('auto-cat', ac.cat || '');
  setVal('auto-published', ac.published || 'all');
  setVal('auto-limit', ac.limit || 5);
  setVal('auto-delay', ac.delay || 4);
  setChk('auto-ai-gate', !!ac.useAiGate);
  setVal('auto-min-score', ac.minMatchScore || 70);
  setChk('auto-realistic', ac.realistic !== false);
  setChk('auto-skip-applied', ac.skipApplied !== false);

  setVal('filter-exclude-keywords', (s.customExcludeKeywords || []).join(', '));
  setVal('filter-include-keywords', (s.customIncludeKeywords || []).join(', '));

  updateCvStatusUI();
  renderCvProfilesList();
  renderCustomQAList();
  renderBlacklistSettings();
  setSettingsDirty(false);
}

function renderCvProfilesList() {
  const listEl = $('cv-profiles-list');
  if (!listEl) return;
  const profiles = Array.isArray(state.cvProfiles) ? state.cvProfiles : [];
  const activeId = state.profile?.activeCvProfileId || 'default';
  const extras = profiles.filter((p) => !p.isPrimary);

  if (!extras.length) {
    listEl.innerHTML =
      '<div style="font-size:12px;color:var(--text-muted);">Inga extra CV-profiler skapade ännu — ditt Standard-CV används för alla ansökningar.</div>';
    return;
  }

  listEl.innerHTML = profiles
    .map((p) => {
      const isActive = p.id === activeId;
      const kwStr = (p.keywords || []).join(', ');
      return `<div class="cv-profile-card ${isActive ? 'active' : ''}">
        <div class="row-between">
          <div class="row" style="gap: 8px;">
            <strong>${escapeHtml(p.name)}</strong>
            ${isActive ? '<span class="badge badge-success" style="font-size:10px;">Standard</span>' : ''}
            <span class="badge badge-neutral" style="font-size:10px;">${escapeHtml(p.cvFileName)} (${p.cvSizeKb || 1} KB)</span>
          </div>
          <div class="row" style="gap: 6px;">
            ${
              !isActive
                ? `<button type="button" data-cvp-activate="${escapeHtml(p.id)}" class="btn btn-secondary btn-xs">Gör till standard</button>`
                : ''
            }
            ${
              !p.isPrimary
                ? `<button type="button" data-cvp-edit="${escapeHtml(p.id)}" class="btn btn-secondary btn-xs">${icon('edit', 12)} ${state.editingCvProfileId === p.id ? 'Stäng' : 'Redigera'}</button>
                   <button type="button" data-cvp-upload="${escapeHtml(p.id)}" class="btn btn-accent-soft btn-xs">${icon('upload', 12)} Byt PDF</button>
                   <button type="button" data-cvp-delete="${escapeHtml(p.id)}" class="btn btn-danger-soft btn-xs">${icon('trash', 12)}</button>`
                : ''
            }
          </div>
        </div>
        ${
          !p.isPrimary
            ? `<div style="font-size:11.5px;color:var(--text-secondary);">Auto-match nyckelord: <strong>${escapeHtml(kwStr || 'Inga (väljs manuellt)')}</strong></div>`
            : '<div style="font-size:11.5px;color:var(--text-secondary);">Huvudprofilen som redigeras ovan och används som standard.</div>'
        }
        ${
          !p.isPrimary && state.editingCvProfileId === p.id
            ? `<div class="cvp-editor">
                <div class="grid-2">
                  <div>
                    <label class="field-label">Profilnamn</label>
                    <input type="text" id="cvp-edit-name-${escapeHtml(p.id)}" class="input" value="${escapeHtml(p.name)}">
                  </div>
                  <div>
                    <label class="field-label">Auto-match nyckelord (kommaseparerat)</label>
                    <input type="text" id="cvp-edit-kw-${escapeHtml(p.id)}" class="input" value="${escapeHtml(kwStr)}">
                  </div>
                </div>
                <div>
                  <div class="row-between" style="margin-bottom:4px;">
                    <label class="field-label" style="margin:0;">CV-text för AI-matchning &amp; brev</label>
                    <button type="button" data-cvp-extract="${escapeHtml(p.id)}" class="btn btn-accent-soft btn-xs">${icon('sparkles', 12)} Läs in text från PDF</button>
                  </div>
                  <textarea id="cvp-edit-cv-${escapeHtml(p.id)}" rows="5" class="textarea">${escapeHtml(p.cvSummary || '')}</textarea>
                </div>
                <div>
                  <label class="field-label">Grundbrev för denna profil</label>
                  <textarea id="cvp-edit-letter-${escapeHtml(p.id)}" rows="5" class="textarea">${escapeHtml(p.letter || '')}</textarea>
                </div>
                <div class="row" style="justify-content:flex-end;">
                  <button type="button" data-cvp-save-edit="${escapeHtml(p.id)}" class="btn btn-success btn-sm">${icon('save', 13)} Spara CV-profil</button>
                </div>
              </div>`
            : ''
        }
      </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-cvp-edit]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.dataset.cvpEdit;
      state.editingCvProfileId = state.editingCvProfileId === id ? '' : id;
      renderCvProfilesList();
    });
  });
  listEl.querySelectorAll('[data-cvp-extract]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.cvpExtract;
      b.disabled = true;
      showToast('Läser in CV-text från profilens PDF...', 'info');
      try {
        const res = await api.extractCvText({ profileId: id });
        if (res?.ok && res.text) {
          const ta = $(`cvp-edit-cv-${id}`);
          if (ta) ta.value = res.text;
          showToast(`CV-text inläst (${res.source}) — klicka "Spara CV-profil"!`, 'success');
        } else {
          showToast(res?.error || 'Kunde inte läsa in text.', 'warn');
        }
      } finally {
        b.disabled = false;
      }
    });
  });
  listEl.querySelectorAll('[data-cvp-save-edit]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.cvpSaveEdit;
      const res = await api.saveCvProfile({
        id,
        name: $(`cvp-edit-name-${id}`)?.value?.trim() || 'CV-profil',
        keywords: $(`cvp-edit-kw-${id}`)?.value || '',
        cvSummary: $(`cvp-edit-cv-${id}`)?.value || '',
        letter: $(`cvp-edit-letter-${id}`)?.value || ''
      });
      if (res?.profile) state.profile = res.profile;
      if (res?.cvProfiles) state.cvProfiles = res.cvProfiles;
      state.editingCvProfileId = '';
      renderCvProfilesList();
      showToast('CV-profil uppdaterad!', 'success');
    });
  });

  listEl.querySelectorAll('[data-cvp-activate]').forEach((b) => {
    b.addEventListener('click', async () => {
      const res = await api.setActiveCvProfile(b.dataset.cvpActivate);
      if (res?.profile) state.profile = res.profile;
      if (res?.cvProfiles) state.cvProfiles = res.cvProfiles;
      renderCvProfilesList();
      showToast('Bytte standard CV-profil!', 'success');
    });
  });
  listEl.querySelectorAll('[data-cvp-upload]').forEach((b) => {
    b.addEventListener('click', async () => {
      const res = await api.uploadCvPdfForProfile(b.dataset.cvpUpload);
      if (!res?.canceled) {
        if (res.profile) state.profile = res.profile;
        if (res.cvProfiles) state.cvProfiles = res.cvProfiles;
        renderCvProfilesList();
        showToast('Laddade upp ny CV-PDF för profilen!', 'success');
      }
    });
  });
  listEl.querySelectorAll('[data-cvp-delete]').forEach((b) => {
    b.addEventListener('click', async () => {
      const res = await api.deleteCvProfile(b.dataset.cvpDelete);
      if (res?.profile) state.profile = res.profile;
      if (res?.cvProfiles) state.cvProfiles = res.cvProfiles;
      renderCvProfilesList();
      showToast('Extra CV-profil borttagen.', 'info');
    });
  });
}

function renderBlacklistSettings() {
  const hiddenCountEl = $('hidden-jobs-count');
  const blockedListEl = $('blocked-employers-list');
  const hiddenIds = state.settings?.hiddenJobIds || [];
  const blocked = state.settings?.blockedEmployers || [];

  if (hiddenCountEl) hiddenCountEl.textContent = String(hiddenIds.length);
  if (!blockedListEl) return;

  if (!blocked.length) {
    blockedListEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">Inga blockerade arbetsgivare.</div>';
    return;
  }

  blockedListEl.innerHTML = blocked
    .map(
      (emp) => `<span class="chip" style="background:var(--danger-soft);color:var(--danger-text);border-color:rgba(244,63,94,0.3);">
        ${escapeHtml(emp)}
        <button type="button" data-unblock-emp="${escapeHtml(emp)}" title="Avblockera arbetsgivare">×</button>
      </span>`
    )
    .join('');

  blockedListEl.querySelectorAll('[data-unblock-emp]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const res = await api.unblockEmployer(btn.dataset.unblockEmp);
      if (res?.settings) state.settings = res.settings;
      renderBlacklistSettings();
      showToast(`Avblockerade "${btn.dataset.unblockEmp}"`, 'info');
    });
  });
}

async function refreshAtsSessionStatus() {
  const badge = $('ats-session-badge');
  try {
    const st = await api.getAtsSessionStatus();
    state.atsSessionInfo = st || null;
    renderBatchPreflightBar();
    if (!badge) return;
    if (st?.exists) {
      const ts = st.updatedAt ? formatDateSv(st.updatedAt) : '';
      badge.className = 'badge badge-success';
      badge.textContent = ts ? `Session sparad (${ts})` : 'Session sparad';
    } else {
      badge.className = 'badge badge-neutral';
      badge.textContent = 'Ingen session';
    }
  } catch {}
}

async function saveProfileAndSettings(silent = false) {
  const getVal = (id, fallback = '') => $(id)?.value ?? fallback;
  const getChkYN = (id) => ($(id)?.checked ? 'Ja' : 'Nej');

  const nextProfile = {
    ...state.profile,
    name: getVal('prof-name').trim(),
    email: getVal('prof-email').trim(),
    phone: getVal('prof-phone').trim(),
    city: getVal('prof-city').trim(),
    postalCode: getVal('prof-postal').trim(),
    address: getVal('prof-address').trim(),
    link: getVal('prof-link').trim(),
    tone: getVal('prof-tone'),
    lang: getVal('prof-lang'),
    apiKey: getVal('prof-apikey').replace(/[\r\n\s"']/g, '').trim(),
    trafiklabApiKey: getVal('prof-trafiklab-key').replace(/[\r\n\s"']/g, '').trim(),
    cvSummary: getVal('prof-cv-summary'),
    letter: getVal('prof-letter'),
    notes: getVal('prof-notes'),
    salutation: getVal('fact-salutation', 'Herr'),
    source: getVal('fact-source'),
    visibility: getVal('fact-visibility'),
    age: getVal('fact-age').trim(),
    license: getVal('fact-license', 'Inget körkort'),
    forklift: getVal('fact-forklift', 'Inget truckkort'),
    workPermit: getVal('fact-workpermit', 'Ja'),
    salary: getVal('fact-salary'),
    startDate: getVal('fact-start'),
    axfoodEmail: getVal('prof-axfood-email').trim(),
    axfoodPassword: getVal('prof-axfood-password'),
    axfoodWorkedBefore: getVal('ax-worked-before', 'Nej'),
    axfoodWorkingNow: getVal('ax-working-now', 'Nej'),
    personalIdCountry: getVal('ax-pid-country', 'Sverige'),
    personalIdType: getVal('ax-pid-type', 'Personnummer'),
    personalNumber: getVal('ax-pid-number').trim(),
    salesServiceExp: getVal('ax-sales-exp'),
    groceryExp: getVal('ax-grocery-exp'),
    shiftEarlyMorning: getChkYN('ax-shift-early'),
    shiftDaytime: getChkYN('ax-shift-day'),
    shiftEvening: getChkYN('ax-shift-evening'),
    shiftWeekend: getChkYN('ax-shift-weekend')
  };

  const saved = await api.saveProfile(nextProfile);
  state.profile = saved.profile;
  state.cv = saved.cv;
  if (saved.cvProfiles) state.cvProfiles = saved.cvProfiles;

  const parseKwInput = (id) =>
    String($(id)?.value || '')
      .split(/[\n,;]+/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 2);

  state.settings = await api.saveSettings({
    autoSubmit: $('admin-auto-submit-toggle')?.checked ?? true,
    showBrowser: $('admin-show-browser-toggle')?.checked ?? false,
    autoReportIssues: $('admin-auto-report-toggle')?.checked ?? true,
    minimizeToTray: $('admin-tray-toggle')?.checked ?? false,
    startAtLogin: $('admin-autostart-toggle')?.checked ?? false,
    customExcludeKeywords: parseKwInput('filter-exclude-keywords'),
    customIncludeKeywords: parseKwInput('filter-include-keywords')
  });

  updateCvStatusUI();
  renderCvProfilesList();
  renderOnboardingBanner();
  renderBatchPreflightBar();
  setSettingsDirty(false);
  if (!silent) showToast('Profil och inställningar sparade på disk!', 'success');
}

async function addCustomQA(q, a) {
  const cleanQ = String(q || '').trim();
  const cleanA = String(a || '').trim();
  if (!cleanQ || !cleanA) return;
  const list = Array.isArray(state.profile.customQA) ? [...state.profile.customQA] : [];
  const existing = list.find((x) => x.q.toLowerCase() === cleanQ.toLowerCase());
  if (existing) existing.a = cleanA;
  else list.unshift({ q: cleanQ, a: cleanA });
  const saved = await api.saveProfile({ ...state.profile, customQA: list });
  state.profile = saved.profile;
  renderCustomQAList();
  refreshTrainingOverview();
}

function renderCustomQAConflicts(qaAudit) {
  const banner = $('qa-conflict-banner');
  const dedupBtn = $('qa-dedup-btn');
  if (!banner) return;
  const conflicts = qaAudit?.conflicts || [];
  const duplicates = qaAudit?.duplicates || [];
  dedupBtn?.classList.toggle('hidden', duplicates.length === 0);

  if (!conflicts.length && !duplicates.length) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  const parts = [];
  if (conflicts.length) {
    parts.push(
      `<strong>${conflicts.length} motsägande svar upptäckta:</strong> ` +
        conflicts
          .slice(0, 3)
          .map((c) => `${escapeHtml(c.topic)} ("${escapeHtml(c.qA)}" = ${escapeHtml(c.aA)} vs "${escapeHtml(c.qB)}" = ${escapeHtml(c.aB)})`)
          .join(' • ')
    );
  }
  if (duplicates.length) {
    parts.push(`<strong>${duplicates.length} snarlika dubbletter</strong> — klicka "Rensa dubbletter" för att städa listan.`);
  }
  banner.innerHTML = parts.join('<br>');
  banner.classList.remove('hidden');
}

function renderCustomQAList() {
  const listEl = $('qa-list');
  if (!listEl) return;
  const items = state.profile.customQA || [];
  if (!items.length) {
    listEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">Inga sparade svar ännu.</div>';
    return;
  }
  listEl.innerHTML = items
    .map(
      (item, idx) => `<div class="qa-item">
        <div style="flex: 1.4; min-width: 180px;"><strong>${escapeHtml(item.q)}</strong></div>
        <span style="color:var(--text-muted);">→</span>
        <input type="text" class="qa-inline-input" data-edit-qa="${idx}" value="${escapeHtml(item.a)}" title="Redigera svaret direkt och tryck Enter">
        <button type="button" data-del-qa="${idx}" class="btn btn-ghost btn-xs" style="color:var(--danger-text);" title="Ta bort">
          ${icon('x', 13)}
        </button>
      </div>`
    )
    .join('');

  const commitInlineEdit = async (idx, val) => {
    const cleanA = String(val || '').trim();
    const list = [...(state.profile.customQA || [])];
    if (!list[idx] || !cleanA || list[idx].a === cleanA) return;
    list[idx] = { ...list[idx], a: cleanA };
    const saved = await api.saveProfile({ ...state.profile, customQA: list });
    state.profile = saved.profile;
    showToast('Uppdaterade svar i AI-minne!', 'success');
    refreshTrainingOverview();
  };

  listEl.querySelectorAll('[data-edit-qa]').forEach((inp) => {
    inp.addEventListener('change', () => commitInlineEdit(Number(inp.dataset.editQa), inp.value));
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        inp.blur();
      }
    });
  });

  listEl.querySelectorAll('[data-del-qa]').forEach((b) => {
    b.addEventListener('click', async () => {
      const next = [...(state.profile.customQA || [])];
      next.splice(Number(b.dataset.delQa), 1);
      const saved = await api.saveProfile({ ...state.profile, customQA: next });
      state.profile = saved.profile;
      renderCustomQAList();
      refreshTrainingOverview();
    });
  });
}

async function refreshTrainingOverview() {
  try {
    const ov = await api.getTrainingOverview();
    state.trainingOverview = ov;
    const r = ov?.readiness || { coveredCount: 0, totalCount: 28, percent: 0, items: [] };
    if ($('ats-readiness-badge')) {
      $('ats-readiness-badge').textContent = `${r.coveredCount} / ${r.totalCount} (${r.percent}%)`;
      $('ats-readiness-badge').className = `badge ${r.percent >= 80 ? 'badge-success' : r.percent >= 50 ? 'badge-accent' : 'badge-warn'}`;
    }
    if ($('ats-readiness-bar')) {
      $('ats-readiness-bar').style.width = `${r.percent}%`;
    }
    if ($('train-scanned-count')) {
      $('train-scanned-count').textContent = String(ov?.scannedTotal || 0);
    }
    renderAtsReadinessPack();
    renderHistoryHarvest(ov?.historyQuestions || []);
    renderCustomQAConflicts(ov?.qaAudit);
  } catch {}
}

function renderAtsReadinessPack() {
  const listEl = $('ats-pack-list');
  if (!listEl) return;
  const items = state.trainingOverview?.readiness?.items || [];
  const onlyUnanswered = Boolean($('ats-pack-unanswered-only')?.checked);
  const visible = onlyUnanswered ? items.filter((i) => !i.covered) : items;

  if (!visible.length) {
    listEl.innerHTML = `<div class="success-banner">Alla ${items.length} svenska ATS-basfrågor är täckta i din profil och ditt AI-minne!</div>`;
    return;
  }

  const byCat = new Map();
  for (const item of visible) {
    if (!byCat.has(item.category)) byCat.set(item.category, []);
    byCat.get(item.category).push(item);
  }

  listEl.innerHTML = [...byCat.entries()]
    .map(
      ([cat, catItems]) => `<div class="train-cat-group">
        <div class="train-cat-header">
          <span>${escapeHtml(cat)}</span>
          <span class="badge badge-neutral" style="font-size:10px;">${catItems.length} st</span>
        </div>
        <div class="train-cat-body">
          ${catItems
            .map((item) => {
              const opts = (item.quickOptions || ['Ja', 'Nej'])
                .map(
                  (opt) =>
                    `<button type="button" class="quick-chip-btn ${item.suggestedAnswer === opt ? 'selected' : ''}" data-chip-target="core-inp-${escapeHtml(item.id)}" data-chip-val="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`
                )
                .join('');
              return `<div class="train-q-card ${item.covered ? 'covered' : ''}">
                <div class="row-between" style="gap:6px;">
                  <div style="font-size:12.5px;font-weight:600;">${escapeHtml(item.question)}</div>
                  <div class="row" style="gap:5px;">
                    ${item.jobSpecific ? '<span class="badge badge-warn" style="font-size:10px;">Beror på jobb/ort</span>' : ''}
                    ${item.covered ? `<span class="badge badge-success" style="font-size:10px;">Täckt (${item.coveredBy === 'profile' ? 'Profil' : 'AI-minne'})</span>` : ''}
                  </div>
                </div>
                <div class="row" style="gap:5px;">${opts}</div>
                <div class="row" style="gap:6px;">
                  <input type="text" id="core-inp-${escapeHtml(item.id)}" data-core-q="${escapeHtml(item.question)}" value="${escapeHtml(item.covered ? item.currentAnswer : item.suggestedAnswer)}" class="input" style="flex:1;padding:5.5px 10px;font-size:12px;">
                  <button type="button" data-core-save="core-inp-${escapeHtml(item.id)}" class="btn btn-primary btn-xs">Spara</button>
                </div>
              </div>`;
            })
            .join('')}
        </div>
      </div>`
    )
    .join('');

  wireTrainingChipsAndButtons(listEl);
}

function renderHistoryHarvest(questions = []) {
  const card = $('history-harvest-card');
  const listEl = $('history-harvest-list');
  const badge = $('history-harvest-badge');
  if (!card || !listEl) return;

  if (!questions.length) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  if (badge) badge.textContent = `${questions.length} olösta`;

  listEl.innerHTML = questions
    .map((q, i) => {
      const inpId = `hist-q-${i}`;
      const chips = (q.options?.length ? q.options : ['Ja', 'Nej'])
        .map((opt) => `<button type="button" class="quick-chip-btn" data-chip-target="${inpId}" data-chip-val="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`)
        .join('');
      return `<div class="train-q-card">
        <div class="row-between" style="gap:6px;">
          <div style="font-size:12.5px;font-weight:600;">${escapeHtml(q.question)}</div>
          <span class="badge badge-warn" style="font-size:10px;">${escapeHtml(q.sampleEmployer || 'Sökta jobb')}${q.count > 1 ? ` ×${q.count}` : ''}</span>
        </div>
        <div class="row" style="gap:5px;">${chips}</div>
        <div class="row" style="gap:6px;">
          <input type="text" id="${inpId}" data-hist-q="${escapeHtml(q.question)}" value="" placeholder="Välj ett alternativ ovan eller skriv ditt svar..." class="input" style="flex:1;padding:5.5px 10px;font-size:12px;">
          <button type="button" data-core-save="${inpId}" class="btn btn-primary btn-xs">Spara</button>
          <button type="button" data-dismiss-q="${escapeHtml(q.question)}" class="btn btn-ghost btn-xs">Hoppa över</button>
        </div>
      </div>`;
    })
    .join('');

  wireTrainingChipsAndButtons(listEl);
}

function wireTrainingChipsAndButtons(rootEl) {
  rootEl.querySelectorAll('[data-chip-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = $(btn.dataset.chipTarget);
      if (inp) inp.value = btn.dataset.chipVal || '';
      const parent = btn.closest('.train-q-card');
      parent?.querySelectorAll('.quick-chip-btn').forEach((c) => c.classList.remove('selected'));
      btn.classList.add('selected');
    });
  });
  rootEl.querySelectorAll('[data-core-save]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const inp = $(btn.dataset.coreSave);
      const q = inp?.dataset.coreQ || inp?.dataset.histQ || inp?.dataset.trainQ || '';
      const ans = inp?.value?.trim() || '';
      if (!q || !ans) return showToast('Välj eller skriv ett svar först.', 'warn');
      await addCustomQA(q, ans);
      btn.closest('.train-q-card')?.remove();
      showToast('Sparat i AI-minne!', 'success');
    });
  });
  rootEl.querySelectorAll('[data-dismiss-q]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const q = btn.dataset.dismissQ;
      const res = await api.dismissTrainingQuestion(q);
      if (res?.settings) state.settings = res.settings;
      if (res?.overview) state.trainingOverview = res.overview;
      btn.closest('.train-q-card')?.remove();
      showToast('Frågan hoppades över (frågas per jobb istället).', 'info');
      refreshTrainingOverview();
    });
  });
}

function renderTrainingScanResults(questions = []) {
  const listEl = $('train-questions-list');
  const saveWrap = $('train-save-all-wrap');
  if (!listEl) return;

  state.trainingScanResults = questions;
  if (!questions.length) {
    listEl.innerHTML =
      '<div class="success-banner">Inga nya obesvarade kontrollfrågor hittades i denna omgång — ditt AI-minne täcker redan bra!</div>';
    saveWrap?.classList.add('hidden');
    return;
  }

  const byCat = new Map();
  for (const q of questions) {
    const cat = q.category || 'Praktiskt & Pendling';
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(q);
  }

  let globalIdx = 0;
  listEl.innerHTML = [...byCat.entries()]
    .map(
      ([cat, catQs]) => `<div class="train-cat-group">
        <div class="train-cat-header">
          <span>${escapeHtml(cat)}</span>
          <span class="badge badge-accent" style="font-size:10px;">${catQs.length} förslag</span>
        </div>
        <div class="train-cat-body">
          ${catQs
            .map((item) => {
              const i = globalIdx++;
              const inpId = `train-ans-${i}`;
              const isLive = item.source === 'live-form';
              const opts = (item.quickOptions?.length ? item.quickOptions : ['Ja', 'Nej'])
                .map(
                  (opt) =>
                    `<button type="button" class="quick-chip-btn ${item.suggestedAnswer === opt ? 'selected' : ''}" data-chip-target="${inpId}" data-chip-val="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`
                )
                .join('');
              return `<div class="train-q-card">
                <div class="row-between" style="gap:6px;">
                  <div style="font-size:12.5px;font-weight:600;">${escapeHtml(item.question || '')}</div>
                  <div class="row" style="gap:5px;">
                    ${
                      isLive
                        ? `<span class="badge badge-success" style="font-size:10px;">Riktigt ATS-formulär${item.sampleEmployer ? ` (${escapeHtml(item.sampleEmployer)})` : ''}</span>`
                        : '<span class="badge badge-neutral" style="font-size:10px;">Annonsanalys</span>'
                    }
                    ${item.jobSpecific ? '<span class="badge badge-warn" style="font-size:10px;">Jobbspecifik — kan hoppas över</span>' : ''}
                  </div>
                </div>
                <div class="row" style="gap:5px;">${opts}</div>
                <div class="row" style="gap:6px;">
                  <input type="text" id="${inpId}" data-train-q="${escapeHtml(item.question || '')}" value="${escapeHtml(item.jobSpecific ? '' : item.suggestedAnswer || '')}" placeholder="${item.jobSpecific ? 'Jobbspecifik — lämna tom eller klicka Hoppa över' : 'Ditt svar...'}" class="input" style="flex:1;padding:5.5px 10px;font-size:12px;">
                  <button type="button" data-core-save="${inpId}" class="btn btn-primary btn-xs">Spara</button>
                  <button type="button" data-dismiss-q="${escapeHtml(item.question || '')}" class="btn btn-ghost btn-xs" title="Spara inte generellt — låt boten fråga per jobb">Hoppa över</button>
                </div>
              </div>`;
            })
            .join('')}
        </div>
      </div>`
    )
    .join('');

  wireTrainingChipsAndButtons(listEl);
  saveWrap?.classList.remove('hidden');
}

async function runTraining200Scan() {
  if (state.trainingRunning) return;
  const statusEl = $('train-status');
  const listEl = $('train-questions-list');
  const saveWrap = $('train-save-all-wrap');
  const btn = $('train-scan-btn');
  const cancelBtn = $('train-cancel-btn');
  const mode = $('train-mode')?.value || 'broad';
  const scope = $('train-scope')?.value || 'region';

  state.trainingRunning = true;
  if (btn) btn.disabled = true;
  cancelBtn?.classList.remove('hidden');
  if (listEl) listEl.innerHTML = '';
  saveWrap?.classList.add('hidden');
  if (statusEl) {
    statusEl.textContent =
      mode === 'deep'
        ? 'Startar djup AI-träning (annonser + lässkyddad ATS-formulärskanner)...'
        : mode === 'broad'
          ? 'Hämtar upp till 500 nya annonser över flera branscher och analyserar med Gemini AI...'
          : 'Hämtar 200 nya annonser och analyserar med Gemini AI...';
  }

  try {
    const res = await api.scanTrainingQuestions({ regions: state.selectedRegions, mode, scope });
    if (res.overview) {
      state.trainingOverview = res.overview;
      if ($('train-scanned-count')) $('train-scanned-count').textContent = String(res.overview.scannedTotal || 0);
    }
    const formNote =
      mode === 'deep'
        ? ` + ${res.crawledForms || 0} riktiga ATS-formulär (${res.liveQuestionCount || 0} formulärfrågor)`
        : '';
    if (statusEl) {
      statusEl.textContent = `Klart! Skannade ${res.scannedCount} realistiska annonser (${res.freshCount || 0} nya)${formNote} via ${res.model || 'Gemini'} — hittade ${(res.questions || []).length} nya frågor:`;
    }
    renderTrainingScanResults(res.questions || []);
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  } finally {
    state.trainingRunning = false;
    if (btn) btn.disabled = false;
    cancelBtn?.classList.add('hidden');
  }
}

// ==================== AI APPLICATION MODAL ====================
function setModalStatus(msg, type = 'info') {
  const el = $('ai-modal-status');
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    return;
  }
  const map = { info: 'info-banner', success: 'success-banner', warn: 'warn-banner', error: 'error-banner' };
  el.className = map[type] || 'info-banner';
  el.textContent = msg;
  el.classList.remove('hidden');
}

function updateLetterWordCount() {
  const w = countWords($('ai-letter')?.value || '');
  if ($('ai-letter-words')) $('ai-letter-words').textContent = `${w} ord`;
}

function setModalBotBusy(busy) {
  state.botActiveInModal = busy;
  if ($('ai-send-auto-btn')) $('ai-send-auto-btn').disabled = busy;
  if ($('ai-send-visible-btn')) $('ai-send-visible-btn').disabled = busy;
  if ($('ai-handover-btn')) $('ai-handover-btn').disabled = busy;
  if ($('ai-regenerate-btn')) $('ai-regenerate-btn').disabled = busy;
  $('ai-cancel-bot-btn')?.classList.toggle('hidden', !busy);
}

function updateModalActionButtons(job) {
  const isEmail = job?._applyMeta?.type === 'email' && !!job?._applyMeta?.email;
  $('ai-email-draft-btn')?.classList.toggle('hidden', !isEmail);
  $('ai-gmail-btn')?.classList.toggle('hidden', !isEmail);
  $('ai-reveal-cv-btn')?.classList.toggle('hidden', !isEmail);
  $('ai-handover-btn')?.classList.toggle('hidden', isEmail);
  $('ai-send-visible-btn')?.classList.toggle('hidden', isEmail);
  $('ai-send-auto-btn')?.classList.toggle('hidden', isEmail);
}

async function openAiModal(job, isTest = false) {
  const reqId = ++state.modalReqSeq;
  state.modalJob = job;
  state.modalIsTest = isTest;

  $('ai-modal')?.classList.remove('hidden');
  $('ai-test-picker-wrap')?.classList.toggle('hidden', !isTest);
  $('ai-modal-steps')?.classList.add('hidden');
  $('ai-report-issue-btn')?.classList.add('hidden');
  if ($('ai-modal-steps')) $('ai-modal-steps').innerHTML = '';
  setModalStatus('');
  updateModalActionButtons(job);

  if (isTest && state.jobs.length) {
    const sel = $('ai-test-job-select');
    if (sel) {
      sel.innerHTML = state.jobs
        .slice(0, 25)
        .map((j) => `<option value="${escapeHtml(j.id)}">${escapeHtml(j.headline)} — ${escapeHtml(j.employer?.name || '')}</option>`)
        .join('');
      if (job?.id) sel.value = job.id;
    }
  }

  if (!job) return;

  // Reset cover letter quick tweaks & custom angle
  state.modalActiveTweak = '';
  if ($('ai-custom-angle')) $('ai-custom-angle').value = '';
  document.querySelectorAll('[data-letter-tweak]').forEach((b) => b.classList.remove('selected'));

  // Populate multi-CV profile selector when user has 2+ CV profiles
  const cvpWrap = $('ai-cv-profile-wrap');
  const cvpSel = $('ai-cv-profile-select');
  const hasMultiCv = Array.isArray(state.cvProfiles) && state.cvProfiles.length > 1;
  state.modalCvProfileId = '';
  if (cvpWrap && cvpSel) {
    cvpWrap.classList.toggle('hidden', !hasMultiCv);
    if (hasMultiCv) {
      cvpSel.innerHTML =
        '<option value="">Automatisk (matcha nyckelord / standard)</option>' +
        state.cvProfiles
          .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.cvFileName)})</option>`)
          .join('');
      cvpSel.value = '';
    }
  }

  $('ai-modal-title').textContent = isTest ? `Testa ansökan: ${job.headline}` : `Ansök: ${job.headline}`;
  $('ai-modal-sub').textContent = `${job.employer?.name || ''} • ${job.workplace_address?.municipality || ''}`;
  $('ai-letter').value = state.profile.letter || '';
  updateLetterWordCount();

  setModalStatus('Skräddarsyr personligt brev med Gemini AI...', 'info');
  const res = await api.tailorCoverLetter(job, state.modalCvProfileId);
  if (reqId !== state.modalReqSeq) return; // User switched job or closed modal

  $('ai-letter').value = res.text || state.profile.letter || '';
  updateLetterWordCount();

  const cvNote =
    res.cvProfileUsed && res.cvProfileUsed.id !== 'default'
      ? ` • CV-profil: ${res.cvProfileUsed.name}`
      : '';
  if (res.tailored) {
    setModalStatus(`Skräddarsytt brev klart (${res.model || 'Gemini'}${cvNote}). Granska och skicka med Auto-bot.`, 'success');
  } else {
    setModalStatus(`Gemini kunde inte nås (${res.error}). Standardbrevet laddades istället.`, 'warn');
  }
}

async function executeModalAutoApply(showBrowser, handover = false) {
  if (!state.modalJob) return;
  if (!state.engineReady) {
    setModalStatus('Webbläsarmotorn är inte redo. Öppna Profil & Inställningar -> Motor & Backup.', 'error');
    return;
  }

  setModalBotBusy(true);
  const stepBox = $('ai-modal-steps');
  if (stepBox) {
    stepBox.innerHTML = '<div>Startar lokal Playwright-motor...</div>';
    stepBox.classList.remove('hidden');
  }
  setModalStatus(
    handover
      ? 'Förifyller formuläret i ett synligt fönster (ingen tidsgräns) — skicka och stäng fönstret när du är klar...'
      : showBrowser
        ? 'Öppnar webbläsarfönster och fyller i ansökan...'
        : 'Kör ansökan i bakgrunden via Auto-Apply bot...',
    'info'
  );

  try {
    const res = await api.runSingleAutoApply({
      job: state.modalJob,
      coverLetter: $('ai-letter')?.value || '',
      cvProfileId: state.modalCvProfileId || '',
      forceShowBrowser: showBrowser || handover,
      forceHeadless: !showBrowser && !handover,
      handover
    });
    state.appliedJobs = res.appliedJobs || state.appliedJobs;
    updateAppliedBadge();
    renderJobList();
    if (state.activeView === 'applied') renderAppliedJobs();

    setModalStatus(
      res.ok
        ? `${res.statusLabel} — sparad i Sökta jobb.`
        : res.handoverCompleted
          ? `${res.statusLabel} — sparad i Sökta jobb.`
          : `${res.statusLabel}: ${res.errorReason}${res.issueReport ? ' (Felrapport sparad till Antigravity-inkorgen)' : ''}`,
      res.ok ? 'success' : res.handoverCompleted || res.requiresManual ? 'warn' : 'error'
    );
    $('ai-report-issue-btn')?.classList.toggle('hidden', !!(res.ok || res.handoverCompleted));
    refreshIssueInboxStatus();
  } finally {
    setModalBotBusy(false);
  }
}

// ==================== EVENT BINDING ====================
function bindEvents() {
  // Sidebar navigation
  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // Settings sub-tabs
  document.querySelectorAll('.subtab-btn[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => switchSubtab(btn.dataset.subtab));
  });

  // Theme toggle
  $('theme-toggle-btn')?.addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toUpperCase();
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
    const modalOpen =
      !$('ai-modal')?.classList.contains('hidden') ||
      !$('snapshot-modal')?.classList.contains('hidden') ||
      !$('external-job-modal')?.classList.contains('hidden');

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      switchView('search');
      $('search-q')?.focus();
      $('search-q')?.select();
    } else if ((e.ctrlKey || e.metaKey) && ['1', '2', '3', '4', '5', '6'].includes(e.key)) {
      const views = ['search', 'radar', 'agent', 'batch', 'applied', 'settings'];
      switchView(views[Number(e.key) - 1]);
    } else if (!isTyping && !modalOpen && state.activeView === 'search' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const visible = getVisibleSearchJobs();
      if (!visible.length) return;
      e.preventDefault();
      const idx = visible.findIndex((j) => j.id === state.selectedJobId);
      const nextIdx =
        e.key === 'ArrowDown'
          ? Math.min(visible.length - 1, idx < 0 ? 0 : idx + 1)
          : Math.max(0, idx <= 0 ? 0 : idx - 1);
      selectJob(visible[nextIdx].id);
      const card = document.querySelector(`.job-card[data-job-id="${CSS.escape(visible[nextIdx].id)}"]`);
      card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else if (e.key === 'Escape') {
      $('region-dropdown-menu')?.classList.add('hidden');
      $('cat-dropdown-menu')?.classList.add('hidden');
      if (!state.botActiveInModal) {
        $('ai-modal')?.classList.add('hidden');
      }
      $('snapshot-modal')?.classList.add('hidden');
      $('external-job-modal')?.classList.add('hidden');
    }
  });

  // Search dropdowns
  $('region-dropdown-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('cat-dropdown-menu')?.classList.add('hidden');
    $('region-dropdown-menu')?.classList.toggle('hidden');
  });
  $('cat-dropdown-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('region-dropdown-menu')?.classList.add('hidden');
    $('cat-dropdown-menu')?.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#region-dropdown-menu') && !e.target.closest('#region-dropdown-btn')) {
      $('region-dropdown-menu')?.classList.add('hidden');
    }
    if (!e.target.closest('#cat-dropdown-menu') && !e.target.closest('#cat-dropdown-btn')) {
      $('cat-dropdown-menu')?.classList.add('hidden');
    }
  });

  // Job search actions
  $('search-submit-btn')?.addEventListener('click', () => runJobSearch());
  $('search-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runJobSearch(); });
  $('search-radius')?.addEventListener('change', () => {
    state.searchRadiusKm = Number($('search-radius')?.value || 0) || 0;
    updateFilterLabelsAndChips();
    runJobSearch();
  });
  $('search-published')?.addEventListener('change', () => runJobSearch());
  $('search-commute')?.addEventListener('change', () => runJobSearch());
  $('search-realistic')?.addEventListener('change', () => runJobSearch());
  $('search-remote')?.addEventListener('change', () => runJobSearch());
  $('search-hide-applied')?.addEventListener('change', () => {
    persistLastSearchState();
    renderJobList();
    const visible = getVisibleSearchJobs();
    if (visible.length && !visible.some((j) => j.id === state.selectedJobId)) {
      selectJob(visible[0].id);
    }
  });
  $('search-sort')?.addEventListener('change', () => {
    persistLastSearchState();
    renderJobList();
    const visible = getVisibleSearchJobs();
    if (visible.length) selectJob(visible[0].id);
  });
  $('search-only-saved-btn')?.addEventListener('click', () => {
    state.showSavedOnly = !state.showSavedOnly;
    updateSavedJobsCount();
    renderJobList();
    const visible = getVisibleSearchJobs();
    if (visible.length) {
      selectJob(visible[0].id);
    } else if ($('job-detail')) {
      $('job-detail').innerHTML = `<div class="empty-state">
        ${icon('star', 34)}
        <h3>${state.showSavedOnly ? 'Inga sparade jobb ännu' : 'Inga annonser'}</h3>
        <p>${state.showSavedOnly ? 'Klicka på "Spara jobb" i en annons för att samla dina favoriter här.' : ''}</p>
      </div>`;
    }
  });
  $('search-reset-btn')?.addEventListener('click', () => {
    state.showSavedOnly = false;
    updateSavedJobsCount();
    if ($('search-q')) $('search-q').value = '';
    state.selectedRegions = [DEFAULT_REGION_ID];
    state.selectedCategories = [];
    state.searchRadiusKm = 0;
    if ($('search-radius')) $('search-radius').value = '0';
    if ($('search-commute')) $('search-commute').value = '0';
    if ($('search-sort')) $('search-sort').value = 'newest';
    if ($('search-published')) $('search-published').value = 'all';
    if ($('search-realistic')) $('search-realistic').checked = true;
    if ($('search-hide-applied')) $('search-hide-applied').checked = false;
    if ($('search-remote')) $('search-remote').checked = false;
    renderFilterDropdowns();
    runJobSearch();
  });

  // Saved search presets (inline save bar, zero window.prompt)
  $('save-preset-toggle-btn')?.addEventListener('click', () => {
    const form = $('preset-save-form');
    const inp = $('preset-name-input');
    if (!form) return;
    form.classList.remove('hidden');
    const defaultName = [
      $('search-q')?.value?.trim(),
      state.searchRadiusKm > 0 ? `${state.searchRadiusKm} km` : REGIONS.find((r) => r.id === state.selectedRegions[0])?.name
    ]
      .filter(Boolean)
      .join(' • ') || 'Min sökning';
    if (inp) {
      inp.value = defaultName;
      inp.focus();
      inp.select();
    }
  });
  $('preset-save-cancel-btn')?.addEventListener('click', () => {
    $('preset-save-form')?.classList.add('hidden');
  });
  const confirmSavePreset = async () => {
    const name = $('preset-name-input')?.value?.trim();
    if (!name) return showToast('Ange ett namn för sökningen.', 'warn');
    const res = await api.saveSearchPreset({
      name,
      q: $('search-q')?.value || '',
      regions: [...state.selectedRegions],
      categories: [...state.selectedCategories],
      radiusKm: state.searchRadiusKm,
      maxCommuteMin: Number($('search-commute')?.value || 0) || 0,
      published: $('search-published')?.value || 'all',
      remote: $('search-remote')?.checked || false,
      realisticOnly: $('search-realistic')?.checked ?? true
    });
    if (res?.settings) state.settings = res.settings;
    $('preset-save-form')?.classList.add('hidden');
    renderSavedPresets();
    showToast(`Sparade sökningen "${name}" (bevakas även av Jobb-radarn)!`, 'success');
  };
  $('preset-save-confirm-btn')?.addEventListener('click', confirmSavePreset);
  $('preset-name-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') confirmSavePreset();
    if (e.key === 'Escape') $('preset-save-form')?.classList.add('hidden');
  });

  // Jobb-radar (24h)
  $('radar-scan-btn')?.addEventListener('click', () => runRadarScan({ silent: false, notifyOnNew: false }));
  $('radar-mark-seen-btn')?.addEventListener('click', async () => {
    if (!state.radarJobs.length) return;
    const ids = state.radarJobs.map((j) => j.id);
    const res = await api.markRadarSeen(ids);
    if (res?.settings) state.settings = res.settings;
    state.radarJobs = state.radarJobs.map((j) => ({ ...j, _isNewRadar: false }));
    state.radarNewCount = 0;
    updateRadarBadge();
    renderRadarResults();
    showToast('Alla jobb i radarn markerades som sedda.', 'info');
  });
  $('radar-send-batch-btn')?.addEventListener('click', () => {
    const webJobs = state.radarJobs.filter((j) => j._applyMeta?.type !== 'email');
    if (!webJobs.length) {
      return showToast('Inga webbansökningsjobb i radarn att skicka till Auto-Ansökan.', 'warn');
    }
    const minScore = collectAutoConfig().minMatchScore || 70;
    const useAiGate = $('auto-ai-gate')?.checked ?? false;
    state.batchQueueSource = 'radar';
    state.batchQueue = webJobs.slice(0, 20).map((j) => ({
      job: j,
      checked: !useAiGate || typeof j._aiScore !== 'number' || j._aiScore >= minScore,
      aiScore: typeof j._aiScore === 'number' ? j._aiScore : null,
      aiReason: j._aiReason || ''
    }));
    switchView('batch');
    renderBatchQueueList(
      `<div class="success-banner">Skickade <strong>${state.batchQueue.length}</strong> webbjobb från Jobb-radarn till Auto-Ansökan. Bocka i/ur och klicka Starta!</div>`
    );
    showToast(`${state.batchQueue.length} radarjobb laddade i Auto-Ansökan!`, 'success');
  });

  // AI Matchning
  $('run-agent-btn')?.addEventListener('click', runJobAgent);

  // Batch runner
  $('copy-search-filters-btn')?.addEventListener('click', () => {
    if ($('auto-q')) $('auto-q').value = $('search-q')?.value || '';
    if ($('auto-region')) $('auto-region').value = state.selectedRegions[0] || '';
    if ($('auto-radius')) $('auto-radius').value = String(state.searchRadiusKm || 0);
    if ($('auto-commute')) $('auto-commute').value = $('search-commute')?.value || '0';
    if ($('auto-cat')) $('auto-cat').value = state.selectedCategories[0] || '';
    if ($('auto-published')) $('auto-published').value = $('search-published')?.value || 'all';
    if ($('auto-realistic')) $('auto-realistic').checked = $('search-realistic')?.checked ?? true;
    showToast('Hämtade filter från Sök jobb!', 'info');
    previewAutoJobs();
  });
  $('batch-select-all-btn')?.addEventListener('click', () => {
    if (!state.batchQueue.length) return;
    state.batchQueue.forEach((x) => { x.checked = true; });
    renderBatchQueueList();
  });
  $('batch-select-none-btn')?.addEventListener('click', () => {
    if (!state.batchQueue.length) return;
    state.batchQueue.forEach((x) => { x.checked = false; });
    renderBatchQueueList();
  });
  $('batch-clear-queue-btn')?.addEventListener('click', () => {
    state.batchQueue = [];
    state.batchQueueSource = 'filter';
    renderBatchQueueList();
    showToast('Kön rensades.', 'info');
  });
  $('auto-preview-btn')?.addEventListener('click', previewAutoJobs);
  $('auto-start-btn')?.addEventListener('click', runBatchAutoApplications);
  $('auto-stop-btn')?.addEventListener('click', async () => {
    state.autoStopRequested = true;
    appendAutoLog('Stoppar aktiv webbläsare omedelbart...');
    await api.cancelAutoApply();
  });
  $('clear-auto-log-btn')?.addEventListener('click', () => {
    if ($('auto-log')) $('auto-log').textContent = '';
  });

  // Applied jobs
  document.querySelectorAll('.applied-filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.appliedFilter = btn.dataset.appliedFilter;
      document.querySelectorAll('.applied-filter-btn').forEach((b) => {
        const active = b.dataset.appliedFilter === state.appliedFilter;
        b.className = `applied-filter-btn btn btn-sm ${active ? 'btn-primary' : 'btn-secondary'}`;
      });
      renderAppliedJobs();
    });
  });
  $('applied-search')?.addEventListener('input', (e) => {
    state.appliedSearchQuery = e.target.value || '';
    renderAppliedJobs();
  });
  $('export-activity-csv-btn')?.addEventListener('click', async () => {
    const month = $('applied-csv-month')?.value || '';
    const res = await api.exportActivityCsv({ month });
    if (!res?.canceled) {
      showToast(`Exporterade Aktivitetsrapport med ${res.count || 0} rader (.csv)!`, 'success');
    }
  });
  $('retry-all-failed-btn')?.addEventListener('click', retryAllFailedJobs);
  $('stop-retry-failed-btn')?.addEventListener('click', async () => {
    state.stopRetryFailed = true;
    await api.cancelAutoApply();
    showToast('Stoppar omkörning...', 'warn');
  });
  $('clear-applied-btn')?.addEventListener('click', async () => {
    const btn = $('clear-applied-btn');
    if (!state.pendingClearApplied) {
      state.pendingClearApplied = true;
      if (btn) btn.textContent = 'Klicka igen för att bekräfta';
      setTimeout(() => {
        state.pendingClearApplied = false;
        if (btn) btn.innerHTML = `${icon('trash', 14)} Rensa historik`;
      }, 4000);
      return;
    }
    state.pendingClearApplied = false;
    if (btn) btn.innerHTML = `${icon('trash', 14)} Rensa historik`;
    state.appliedJobs = await api.clearAppliedJobs();
    renderAppliedJobs();
    renderJobList();
    showToast('Ansökningshistoriken rensades.', 'info');
  });

  // Settings & Profile
  $('save-profile-btn')?.addEventListener('click', () => saveProfileAndSettings(false));
  $('view-settings')?.addEventListener('input', (e) => {
    if (e.target.closest('#cvp-name, #cvp-keywords, #qa-new-q, #qa-new-a, #backup-include-secrets, #ats-pack-list, #history-harvest-list, #train-questions-list, #qa-list')) return;
    setSettingsDirty(true);
  });
  $('view-settings')?.addEventListener('change', (e) => {
    if (e.target.closest('#cvp-name, #cvp-keywords, #qa-new-q, #qa-new-a, #backup-include-secrets, #ats-pack-list, #history-harvest-list, #train-questions-list, #qa-list, #ats-pack-unanswered-only, #train-mode, #train-scope, #admin-auto-submit-toggle, #admin-show-browser-toggle, #admin-auto-report-toggle, #admin-tray-toggle, #admin-autostart-toggle')) return;
    setSettingsDirty(true);
  });
  $('toggle-apikey-btn')?.addEventListener('click', () => {
    const inp = $('prof-apikey');
    if (inp) inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  $('test-apikey-btn')?.addEventListener('click', async () => {
    await saveProfileAndSettings(true);
    await verifyGeminiStatus(true);
  });

  $('upload-cv-btn')?.addEventListener('click', async () => {
    const res = await api.uploadCvPdf();
    if (!res.canceled && res.cv) {
      state.cv = res.cv;
      if (res.cvProfiles) state.cvProfiles = res.cvProfiles;
      updateCvStatusUI();
      renderCvProfilesList();
      renderBatchPreflightBar();
      renderOnboardingBanner();
      showToast(`Laddade upp nytt CV: ${res.cv.name} — klicka "Läs in text från PDF" för att synka AI-texten!`, 'success');
    }
  });
  $('extract-cv-text-btn')?.addEventListener('click', async () => {
    const btn = $('extract-cv-text-btn');
    if (btn) btn.disabled = true;
    showToast('Läser in text från din CV-PDF...', 'info');
    try {
      const res = await api.extractCvText({ profileId: 'default' });
      if (res?.ok && res.text) {
        if ($('prof-cv-summary')) $('prof-cv-summary').value = res.text;
        await saveProfileAndSettings(true);
        showToast(`CV-text inläst och sparad (${res.source})!`, 'success');
      } else {
        showToast(res?.error || 'Kunde inte läsa in text från PDF.', 'warn');
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('cvp-add-btn')?.addEventListener('click', async () => {
    const name = $('cvp-name')?.value?.trim();
    const keywords = $('cvp-keywords')?.value?.trim() || '';
    if (!name) return showToast('Ange ett namn för den nya CV-profilen.', 'warn');
    const res = await api.saveCvProfile({
      name,
      keywords,
      cvSummary: $('prof-cv-summary')?.value || state.profile.cvSummary || '',
      letter: $('prof-letter')?.value || state.profile.letter || ''
    });
    if (res?.profile) state.profile = res.profile;
    if (res?.cvProfiles) state.cvProfiles = res.cvProfiles;
    if ($('cvp-name')) $('cvp-name').value = '';
    if ($('cvp-keywords')) $('cvp-keywords').value = '';
    renderCvProfilesList();
    showToast(`Skapade CV-profil "${name}" — ladda gärna upp en egen PDF till den!`, 'success');
  });
  $('open-cv-pdf-btn')?.addEventListener('click', async () => {
    const res = await api.openCvPdf();
    if (!res.ok) showToast(res.error || 'Kunde inte öppna PDF.', 'error');
  });
  $('reset-cv-pdf-btn')?.addEventListener('click', async () => {
    await saveProfileAndSettings(true);
    const res = await api.resetCvPdf();
    if (res.ok && res.cv) {
      state.cv = res.cv;
      updateCvStatusUI();
      showToast('Återskapade PDF-CV från din CV-text!', 'success');
    }
  });

  $('qa-add-btn')?.addEventListener('click', async () => {
    const q = $('qa-new-q')?.value || '';
    const a = $('qa-new-a')?.value || '';
    if (!q.trim() || !a.trim()) return showToast('Fyll i både fråga och svar.', 'warn');
    await addCustomQA(q, a);
    if ($('qa-new-q')) $('qa-new-q').value = '';
    if ($('qa-new-a')) $('qa-new-a').value = '';
    showToast('Sparat i AI-minne!', 'success');
  });

  $('clear-hidden-jobs-btn')?.addEventListener('click', async () => {
    const res = await api.unhideJob('*');
    if (res?.settings) state.settings = res.settings;
    renderBlacklistSettings();
    showToast('Alla dolda jobb återställdes!', 'info');
  });

  $('ats-pack-unanswered-only')?.addEventListener('change', renderAtsReadinessPack);
  $('ats-pack-save-all-btn')?.addEventListener('click', async () => {
    let count = 0;
    const list = Array.isArray(state.profile.customQA) ? [...state.profile.customQA] : [];
    for (const inp of document.querySelectorAll('#ats-pack-list [data-core-q]')) {
      const ans = inp.value.trim();
      const q = inp.dataset.coreQ;
      if (!q || !ans) continue;
      const existing = list.find((x) => x.q.toLowerCase() === q.toLowerCase());
      if (existing) existing.a = ans;
      else list.unshift({ q, a: ans });
      count++;
    }
    if (!count) return showToast('Inga ifyllda basfrågor att spara.', 'warn');
    const saved = await api.saveProfile({ ...state.profile, customQA: list });
    state.profile = saved.profile;
    renderCustomQAList();
    await refreshTrainingOverview();
    showToast(`Sparade ${count} ATS-basfrågor till AI-minne!`, 'success');
  });

  $('qa-dedup-btn')?.addEventListener('click', async () => {
    const dups = state.trainingOverview?.qaAudit?.duplicates || [];
    if (!dups.length) return;
    const removeIdx = new Set(dups.map((d) => d.indexB));
    const next = (state.profile.customQA || []).filter((_, i) => !removeIdx.has(i));
    const saved = await api.saveProfile({ ...state.profile, customQA: next });
    state.profile = saved.profile;
    renderCustomQAList();
    await refreshTrainingOverview();
    showToast(`Rensade ${removeIdx.size} dubblett${removeIdx.size === 1 ? '' : 'er'} i AI-minnet!`, 'success');
  });

  $('train-scan-btn')?.addEventListener('click', runTraining200Scan);
  $('train-cancel-btn')?.addEventListener('click', async () => {
    await api.cancelTrainingScan();
    showToast('Avbryter AI-träning...', 'warn');
  });
  $('train-reset-btn')?.addEventListener('click', async () => {
    const res = await api.resetTrainingHistory();
    if (res?.settings) state.settings = res.settings;
    if (res?.overview) state.trainingOverview = res.overview;
    await refreshTrainingOverview();
    showToast('Nollställde skanningshistorik och överhoppade frågor!', 'info');
  });
  $('train-save-all-btn')?.addEventListener('click', async () => {
    let count = 0;
    const list = Array.isArray(state.profile.customQA) ? [...state.profile.customQA] : [];
    for (const inp of document.querySelectorAll('#train-questions-list [data-train-q]')) {
      const ans = inp.value.trim();
      const q = inp.dataset.trainQ;
      if (!q || !ans) continue;
      const existing = list.find((x) => x.q.toLowerCase() === q.toLowerCase());
      if (existing) existing.a = ans;
      else list.unshift({ q, a: ans });
      count++;
    }
    if (!count) return showToast('Inga ifyllda svar att spara.', 'warn');
    const saved = await api.saveProfile({ ...state.profile, customQA: list });
    state.profile = saved.profile;
    renderCustomQAList();
    await refreshTrainingOverview();
    showToast(`Sparade ${count} svar till AI-minne!`, 'success');
  });
  api.onTrainingProgress(({ message }) => {
    if (state.trainingRunning && $('train-status') && message) {
      $('train-status').textContent = message;
    }
  });

  $('recheck-engine-btn')?.addEventListener('click', refreshEngineStatus);

  // Auto-Updater buttons
  $('check-updates-btn')?.addEventListener('click', async () => {
    const btn = $('check-updates-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await api.checkForUpdates();
      renderUpdaterState(res);
      if (res?.message) showToast(res.message, res.status === 'error' ? 'warn' : 'info');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  const triggerUpdateAction = async () => {
    const u = state.updaterState;
    if (u?.status === 'downloaded' && u.canAutoInstall) {
      showToast('Startar om och installerar uppdatering...', 'info');
      await api.installUpdate();
    } else if (u?.releasesUrl) {
      await api.openExternal(u.releasesUrl);
    }
  };
  $('titlebar-update-btn')?.addEventListener('click', triggerUpdateAction);
  $('sidebar-update-action-btn')?.addEventListener('click', triggerUpdateAction);
  $('install-update-settings-btn')?.addEventListener('click', triggerUpdateAction);
  $('open-releases-btn')?.addEventListener('click', () => {
    api.openExternal(state.updaterState?.releasesUrl || 'https://github.com/mStahlbrink/Platssok-ai/releases');
  });

  api.onUpdaterStatus((u) => renderUpdaterState(u));
  $('install-browser-btn')?.addEventListener('click', async () => {
    const btn = $('install-browser-btn');
    if (btn) btn.disabled = true;
    showToast('Installerar Playwright Chromium i bakgrunden (kan ta 30–60s)...', 'info');
    try {
      await api.installBrowser();
      await refreshEngineStatus();
      showToast('Playwright Chromium installerad!', 'success');
    } catch (err) {
      showToast(`Installation misslyckades: ${err.message}`, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('admin-auto-submit-toggle')?.addEventListener('change', () => saveProfileAndSettings(true));
  $('admin-show-browser-toggle')?.addEventListener('change', () => saveProfileAndSettings(true));
  $('admin-auto-report-toggle')?.addEventListener('change', () => saveProfileAndSettings(true));
  $('admin-tray-toggle')?.addEventListener('change', async () => {
    await saveProfileAndSettings(true);
    const on = $('admin-tray-toggle')?.checked;
    showToast(
      on
        ? 'System Tray aktiverad — kryssar du fönstret fortsätter Jobb-radarn bevaka i bakgrunden!'
        : 'System Tray avstängd — fönstret avslutar appen som vanligt.',
      'info'
    );
  });
  $('admin-autostart-toggle')?.addEventListener('change', () => saveProfileAndSettings(true));

  // One-click Saved ATS Login Sessions
  document.querySelectorAll('[data-ats-login]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!state.engineReady) return showToast('Webbläsarmotorn är inte redo.', 'error');
      const url = btn.dataset.atsLogin;
      const label = btn.dataset.atsLabel || 'ATS-portal';
      btn.disabled = true;
      showToast(`Öppnar ${label} — logga in och stäng fönstret så sparas din session automatiskt.`, 'info');
      try {
        const res = await api.openAtsLoginSession({ url, label });
        await refreshAtsSessionStatus();
        showToast(
          res.ok ? `Session sparad för ${label}!` : res.error || 'Kunde inte öppna inloggningsfönster.',
          res.ok ? 'success' : 'warn'
        );
      } finally {
        btn.disabled = false;
      }
    });
  });
  $('ats-clear-sessions-btn')?.addEventListener('click', async () => {
    await api.clearAtsSessions();
    await refreshAtsSessionStatus();
    showToast('Alla sparade ATS-sessioner rensades.', 'info');
  });

  api.onTrayScanRadar(() => {
    runRadarScan({ silent: false, notifyOnNew: true });
  });
  $('open-issue-inbox-btn')?.addEventListener('click', () => api.openIssueInboxFolder());
  $('ai-report-issue-btn')?.addEventListener('click', () => {
    if (state.modalJob?.id) handleReportIssueToAntigravity(state.modalJob.id);
  });

  $('export-backup-btn')?.addEventListener('click', async () => {
    const includeSecrets = Boolean($('backup-include-secrets')?.checked);
    const res = await api.exportBackup({ includeSecrets, includeCvPdf: true });
    if (!res.canceled) {
      showToast(
        includeSecrets
          ? 'Backup exporterad (inkl. CV-PDF och hemligheter — förvara säkert!).'
          : 'Säker backup exporterad (inkl. CV-PDF, utan hemliga nycklar/lösenord)!',
        'success'
      );
    }
  });
  $('import-backup-btn')?.addEventListener('click', async () => {
    try {
      const res = await api.importBackup();
      if (!res.canceled) {
        state.profile = res.profile;
        state.settings = res.settings;
        state.appliedJobs = res.appliedJobs;
        state.cv = res.cv;
        if (res.cvProfiles) state.cvProfiles = res.cvProfiles;
        loadSettingsForm();
        updateAppliedBadge();
        renderOnboardingBanner();
        renderBatchPreflightBar();
        showToast('Backup importerad!', 'success');
      }
    } catch (err) {
      showToast(`Kunde inte importera: ${err.message}`, 'error');
    }
  });

  // External Job URL Modal (#external-job-modal)
  const setExtStatus = (msg, type = 'info') => {
    const el = $('ext-status');
    if (!el) return;
    if (!msg) return el.classList.add('hidden');
    const map = { info: 'info-banner', success: 'success-banner', warn: 'warn-banner', error: 'error-banner' };
    el.className = map[type] || 'info-banner';
    el.textContent = msg;
    el.classList.remove('hidden');
  };
  const showExtCvPreview = (job) => {
    const el = $('ext-cv-preview');
    if (!el) return;
    const m = job?._matchedCv;
    if (!m) return el.classList.add('hidden');
    el.className = 'success-banner';
    el.textContent =
      m.matchMode === 'auto'
        ? `Auto-matchad CV-profil: ${m.name} (väljs automatiskt vid brev & ansökan)`
        : `Vald CV-profil: ${m.name}`;
    el.classList.remove('hidden');
  };
  $('open-external-job-btn')?.addEventListener('click', () => {
    state.externalJobDraft = null;
    if ($('ext-job-url')) $('ext-job-url').value = '';
    if ($('ext-title')) $('ext-title').value = '';
    if ($('ext-employer')) $('ext-employer').value = '';
    if ($('ext-city')) $('ext-city').value = '';
    if ($('ext-email')) $('ext-email').value = '';
    if ($('ext-desc')) $('ext-desc').value = '';
    setExtStatus('');
    $('ext-cv-preview')?.classList.add('hidden');
    $('external-job-modal')?.classList.remove('hidden');
    $('ext-job-url')?.focus();
  });
  $('ext-modal-close')?.addEventListener('click', () => $('external-job-modal')?.classList.add('hidden'));
  $('ext-fetch-btn')?.addEventListener('click', async () => {
    const url = $('ext-job-url')?.value?.trim() || '';
    if (!url) return setExtStatus('Klistra in en jobblänk (https://...) först.', 'warn');
    const btn = $('ext-fetch-btn');
    if (btn) btn.disabled = true;
    setExtStatus('Hämtar annonsinfo från länken...', 'info');
    try {
      const res = await api.fetchExternalJob(url);
      if (res.job) {
        state.externalJobDraft = res.job;
        if ($('ext-title')) $('ext-title').value = res.job.headline || '';
        if ($('ext-employer')) $('ext-employer').value = res.job.employer?.name || '';
        if ($('ext-city')) $('ext-city').value = res.job.workplace_address?.municipality || '';
        if ($('ext-email')) $('ext-email').value = res.job._applyMeta?.email || '';
        if ($('ext-desc')) $('ext-desc').value = res.job.description?.text || '';
        showExtCvPreview(res.job);
      }
      if (res.ok) {
        setExtStatus('Annons hämtad! Granska fälten nedan och klicka "Öppna i Ansök med AI".', 'success');
      } else {
        setExtStatus(res.error || 'Kunde inte läsa hela sidan — klistra in annonstexten nedan.', 'warn');
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  const buildExternalJobFromForm = async () => {
    const url = $('ext-job-url')?.value?.trim() || '';
    const headline = $('ext-title')?.value?.trim() || '';
    const employer = $('ext-employer')?.value?.trim() || '';
    const municipality = $('ext-city')?.value?.trim() || '';
    const email = $('ext-email')?.value?.trim() || '';
    const description = $('ext-desc')?.value?.trim() || '';
    if (!url && !email) {
      setExtStatus('Ange antingen en jobblänk (URL) eller en e-postadress.', 'warn');
      return null;
    }
    if (!headline) {
      setExtStatus('Fyll i en jobbtitel först.', 'warn');
      return null;
    }
    const res = await api.buildManualExternalJob({ url, headline, employer, municipality, email, description });
    return res?.job || null;
  };
  $('ext-open-apply-btn')?.addEventListener('click', async () => {
    const job = await buildExternalJobFromForm();
    if (!job) return;
    $('external-job-modal')?.classList.add('hidden');
    openAiModal(job, false);
  });
  $('ext-save-bookmark-btn')?.addEventListener('click', async () => {
    const job = await buildExternalJobFromForm();
    if (!job) return;
    const res = await api.saveBookmarkJob(job);
    if (res?.settings) state.settings = res.settings;
    updateSavedJobsCount();
    $('external-job-modal')?.classList.add('hidden');
    showToast(`Sparade "${job.headline}" i Sparade jobb!`, 'success');
  });

  // Modals
  $('open-test-modal-btn')?.addEventListener('click', () => {
    const target = state.jobs.find((j) => j.id === state.selectedJobId) || state.jobs[0];
    if (!target) return showToast('Sök fram minst ett jobb först.', 'warn');
    openAiModal(target, true);
  });
  $('ai-test-job-select')?.addEventListener('change', (e) => {
    const job = state.jobs.find((j) => j.id === e.target.value);
    if (job) openAiModal(job, true);
  });
  $('ai-modal-close')?.addEventListener('click', () => {
    if (state.botActiveInModal) return showToast('Avbryt boten först innan du stänger.', 'warn');
    state.modalReqSeq++;
    $('ai-modal')?.classList.add('hidden');
  });
  $('snap-close')?.addEventListener('click', () => $('snapshot-modal')?.classList.add('hidden'));

  $('ai-letter')?.addEventListener('input', updateLetterWordCount);
  const regenerateModalLetter = async (tweakOverride = null) => {
    if (!state.modalJob) return;
    if (tweakOverride !== null) state.modalActiveTweak = tweakOverride;
    const customAngle = $('ai-custom-angle')?.value?.trim() || '';
    const reqId = ++state.modalReqSeq;
    setModalStatus('Skräddarsyr personligt brev med Gemini AI...', 'info');
    const res = await api.tailorCoverLetter(state.modalJob, state.modalCvProfileId, {
      customAngle,
      tweak: state.modalActiveTweak
    });
    if (reqId !== state.modalReqSeq) return;
    $('ai-letter').value = res.text || $('ai-letter').value;
    updateLetterWordCount();
    const cvNote = res.cvProfileUsed?.name ? ` • ${res.cvProfileUsed.name}` : '';
    setModalStatus(
      res.tailored ? `Brev uppdaterat (${res.model}${cvNote})!` : `Fel: ${res.error}`,
      res.tailored ? 'success' : 'warn'
    );
  };
  $('ai-cv-profile-select')?.addEventListener('change', (e) => {
    state.modalCvProfileId = e.target.value || '';
    regenerateModalLetter();
  });
  document.querySelectorAll('[data-letter-tweak]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tw = btn.dataset.letterTweak || '';
      const next = state.modalActiveTweak === tw ? '' : tw;
      document.querySelectorAll('[data-letter-tweak]').forEach((b) =>
        b.classList.toggle('selected', b.dataset.letterTweak === next && !!next)
      );
      regenerateModalLetter(next);
    });
  });
  $('ai-custom-angle')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      regenerateModalLetter();
    }
  });
  $('ai-regenerate-btn')?.addEventListener('click', () => regenerateModalLetter());
  $('ai-copy-btn')?.addEventListener('click', async () => {
    const ok = await copyToClipboard($('ai-letter')?.value || '');
    showToast(ok ? 'Personligt brev kopierat!' : 'Kunde inte kopiera.', ok ? 'success' : 'warn');
  });
  $('ai-open-url-btn')?.addEventListener('click', () => {
    if (state.modalJob) api.openExternal(getJobApplyUrl(state.modalJob));
  });
  $('ai-send-auto-btn')?.addEventListener('click', () => executeModalAutoApply(false, false));
  $('ai-send-visible-btn')?.addEventListener('click', () => executeModalAutoApply(true, false));
  $('ai-handover-btn')?.addEventListener('click', () => executeModalAutoApply(true, true));
  $('ai-email-draft-btn')?.addEventListener('click', async () => {
    if (!state.modalJob) return;
    const res = await api.openEmailDraft({
      job: state.modalJob,
      coverLetter: $('ai-letter')?.value || '',
      cvProfileId: state.modalCvProfileId || ''
    });
    if (res.appliedJobs) {
      state.appliedJobs = res.appliedJobs;
      updateAppliedBadge();
      renderJobList();
    }
    setModalStatus(
      res.ok ? `E-postutkast öppnat till ${res.to} med bifogat CV (${res.cvName})!` : res.error || 'Kunde inte öppna e-postklienten.',
      res.ok ? 'success' : 'warn'
    );
  });
  $('ai-gmail-btn')?.addEventListener('click', async () => {
    if (!state.modalJob) return;
    const res = await api.openGmailDraft({ job: state.modalJob, coverLetter: $('ai-letter')?.value || '' });
    if (res.appliedJobs) {
      state.appliedJobs = res.appliedJobs;
      updateAppliedBadge();
      renderJobList();
    }
    setModalStatus(
      res.ok ? `Gmail-utkast öppnat till ${res.to}! Klicka "Visa CV-fil" om du vill dra in ditt PDF-CV.` : res.error || 'Fel vid öppning av Gmail.',
      res.ok ? 'success' : 'warn'
    );
  });
  $('ai-reveal-cv-btn')?.addEventListener('click', async () => {
    const res = await api.revealCvInFolder();
    if (!res.ok) showToast(res.error || 'Ingen CV-fil hittades.', 'error');
  });
  $('ai-cancel-bot-btn')?.addEventListener('click', async () => {
    await api.cancelAutoApply();
    setModalStatus('Avbryter aktiv bot...', 'warn');
  });

  // Live step stream from Main Process
  api.onAutoApplyStep(({ step, steps }) => {
    if (state.autoRunning) {
      appendAutoLog(`  ↳ ${step}`);
    }
    if (state.botActiveInModal && $('ai-modal-steps')) {
      $('ai-modal-steps').innerHTML = (steps || [])
        .map((s) => `<div>• ${escapeHtml(s)}</div>`)
        .join('');
      $('ai-modal-steps').scrollTop = $('ai-modal-steps').scrollHeight;
    }
  });
}

// ==================== INITIALIZATION ====================
async function init() {
  hydrateIcons();

  const [info, persisted] = await Promise.all([api.getAppInfo(), api.loadState()]);
  state.profile = persisted.profile || {};
  state.settings = persisted.settings || {};
  state.appliedJobs = persisted.appliedJobs || [];
  state.cv = persisted.cv || null;
  state.cvProfiles = persisted.cvProfiles || [];

  if ($('app-version-pill')) $('app-version-pill').textContent = `v${info.version} Desktop`;
  if ($('storage-info-text')) {
    $('storage-info-text').textContent = `Data sparas lokalt i ${info.userDataDir}${
      info.encryptedSecrets ? ' (API-nyckel, lösenord och personnummer är Windows-krypterade).' : '.'
    }`;
  }

  applyTheme(state.settings.theme || 'dark');
  state.homeCoords = state.settings.homeCoords || null;

  // Restore last used Sök jobb filters seamlessly across restarts
  const last = state.settings.lastSearch;
  if (last && typeof last === 'object') {
    if ($('search-q')) $('search-q').value = last.q || '';
    if (Array.isArray(last.regions)) state.selectedRegions = [...last.regions];
    if (Array.isArray(last.categories)) state.selectedCategories = [...last.categories];
    state.searchRadiusKm = Number(last.radiusKm) || 0;
    if ($('search-radius')) $('search-radius').value = String(state.searchRadiusKm);
    if ($('search-commute')) $('search-commute').value = String(Number(last.maxCommuteMin) || 0);
    if ($('search-published')) $('search-published').value = last.published || 'all';
    if ($('search-remote')) $('search-remote').checked = !!last.remote;
    if ($('search-realistic')) $('search-realistic').checked = last.realisticOnly !== false;
    if ($('search-hide-applied')) $('search-hide-applied').checked = !!last.hideApplied;
    if ($('search-sort')) $('search-sort').value = last.sortBy || 'newest';
  }

  renderFilterDropdowns();
  renderSavedPresets();
  populateStaticSelects();
  loadSettingsForm();
  updateAppliedBadge();
  updateSavedJobsCount();
  renderOnboardingBanner();
  renderBatchPreflightBar();
  bindEvents();

  // Live background checks
  refreshEngineStatus();
  refreshIssueInboxStatus();
  refreshAtsSessionStatus();
  verifyGeminiStatus(false);
  api.getUpdaterState().then(renderUpdaterState).catch(() => {});
  api
    .getOccupationFields()
    .then((fields) => {
      if (Array.isArray(fields) && fields.length >= 15) {
        state.categories = fields;
        renderFilterDropdowns();
        populateStaticSelects();
      }
    })
    .catch(() => {});

  runJobSearch();

  // Built-in 24h Jobb-radar: automatic background scan after startup + every 6 hours while open
  setTimeout(() => runRadarScan({ silent: true, notifyOnNew: true }), 7000);
  setInterval(() => runRadarScan({ silent: true, notifyOnNew: true }), 6 * 60 * 60 * 1000);
}

init().catch((err) => {
  console.error('Init failed:', err);
  showToast(`Startfel: ${err.message}`, 'error');
});
