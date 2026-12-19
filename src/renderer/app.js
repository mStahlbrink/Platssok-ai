// PlatsSök AI Desktop v4.0 — Renderer Controller
import { icon } from './icons.js';
import { DEFAULT_REGION_ID, REGIONS, DEFAULT_CATEGORIES } from './constants.js';

const api = window.platssokAPI;

const VIEW_LABELS = {
  search: 'Sök jobb',
  agent: 'AI Matchning',
  batch: 'Auto-Ansökan',
  applied: 'Sökta jobb',
  settings: 'Profil & Inställningar'
};

const state = {
  activeView: 'search',
  activeSubtab: 'profile',
  categories: [...DEFAULT_CATEGORIES],
  profile: {},
  settings: {},
  cv: null,
  appliedJobs: [],
  appliedFilter: 'all',
  selectedRegions: [DEFAULT_REGION_ID],
  selectedCategories: [],
  jobs: [],
  totalAds: 0,
  totalVacancies: 0,
  filteredOutCount: 0,
  selectedJobId: null,
  modalJob: null,
  modalIsTest: false,
  modalReqSeq: 0,
  searchReqSeq: 0,
  engineReady: false,
  engineInfo: null,
  updaterState: null,
  autoRunning: false,
  autoStopRequested: false,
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
  state.activeView = view;
  document.querySelectorAll('.view-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `view-${view}`);
  });
  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  if ($('titlebar-crumb')) $('titlebar-crumb').textContent = VIEW_LABELS[view] || view;

  if (view === 'applied') renderAppliedJobs();
  if (view === 'settings') {
    loadSettingsForm();
    refreshEngineStatus();
    refreshIssueInboxStatus();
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
    if (dot) dot.className = 'status-dot online';
    if (lbl) lbl.textContent = `Gemini: ${res.model}`;
    if (st) {
      st.className = 'success-banner';
      st.textContent = `Ansluten till ${res.model} (svar: "${res.reply}")`;
      st.classList.remove('hidden');
    }
  } catch (err) {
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

  if ($('region-dropdown-label')) {
    $('region-dropdown-label').textContent =
      regNames.length === 0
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
  for (const id of state.selectedRegions) {
    const r = REGIONS.find((x) => x.id === id);
    if (r) {
      html.push(
        `<span class="chip">${escapeHtml(r.name)}<button type="button" data-remove-region="${escapeHtml(id)}">×</button></span>`
      );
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
async function runJobSearch() {
  const reqId = ++state.searchReqSeq;
  const listEl = $('job-list');
  const summaryEl = $('results-summary');
  const actionsEl = $('results-actions');

  if (summaryEl) summaryEl.textContent = 'Hämtar annonser från Arbetsförmedlingen...';
  if (listEl) {
    listEl.innerHTML = `<div class="empty-state"><p>Söker lediga jobb...</p></div>`;
  }

  try {
    const q = $('search-q')?.value || '';
    const published = $('search-published')?.value || 'all';
    const remote = $('search-remote')?.checked || false;
    const realisticOnly = $('search-realistic')?.checked ?? true;

    const res = await api.searchJobs({
      q,
      regions: state.selectedRegions,
      categories: state.selectedCategories,
      published,
      remote,
      realisticOnly,
      limit: 100
    });

    if (reqId !== state.searchReqSeq) return; // Stale search

    state.jobs = res.jobs || [];
    state.totalAds = res.totalAds || 0;
    state.totalVacancies = res.totalVacancies || 0;
    state.filteredOutCount = res.filteredOutCount || 0;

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
    if (state.jobs.length > 0) {
      selectJob(state.jobs[0].id);
    } else if ($('job-detail')) {
      $('job-detail').innerHTML = `<div class="empty-state">
        ${icon('search', 36)}
        <h3>Inga annonser hittades</h3>
        <p>Prova att bredda sökordet, lägga till fler län eller stänga av CV-filtret.</p>
      </div>`;
    }
  } catch (err) {
    if (reqId !== state.searchReqSeq) return;
    if (summaryEl) summaryEl.textContent = 'Sökningen misslyckades';
    if (listEl) {
      listEl.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
    }
  }
}

function renderJobList() {
  const listEl = $('job-list');
  if (!listEl) return;
  if (!state.jobs.length) {
    listEl.innerHTML = `<div class="empty-state"><p>Inga matchande annonser med nuvarande filter.</p></div>`;
    return;
  }

  const appliedMap = new Map(state.appliedJobs.map((a) => [a.jobId, a]));

  listEl.innerHTML = state.jobs
    .map((job) => {
      const isSelected = job.id === state.selectedJobId;
      const appRec = appliedMap.get(job.id);
      const employer = job.employer?.name || 'Okänd arbetsgivare';
      const city = job.workplace_address?.municipality || job.workplace_address?.region || 'Sverige';
      const pub = formatDateSv(job.publication_date);
      const isEmailOnly = job._applyMeta?.type === 'email';

      return `<div class="job-card ${isSelected ? 'selected' : ''}" data-job-id="${escapeHtml(job.id)}">
        <div class="job-card-top">
          <h3 class="job-card-title">${escapeHtml(job.headline || 'Utan titel')}</h3>
          ${
            appRec
              ? `<span class="badge ${isSuccessStatus(appRec.status) ? 'badge-success' : 'badge-warn'}">${
                  isSuccessStatus(appRec.status) ? 'Sökt' : 'Försökt'
                }</span>`
              : ''
          }
        </div>
        <p class="job-card-employer">${escapeHtml(employer)}</p>
        <div class="job-card-meta">
          <span>${icon('mapPin', 12)} ${escapeHtml(city)}</span>
          <span>${icon('calendar', 12)} ${escapeHtml(pub)}</span>
          ${isEmailOnly ? `<span class="badge badge-neutral" style="padding:1px 6px;font-size:10px;">E-post</span>` : ''}
        </div>
      </div>`;
    })
    .join('');

  listEl.querySelectorAll('.job-card').forEach((card) => {
    card.addEventListener('click', () => selectJob(card.dataset.jobId));
  });
}

function selectJob(jobId) {
  state.selectedJobId = jobId;
  document.querySelectorAll('.job-card').forEach((el) => {
    el.classList.toggle('selected', el.dataset.jobId === jobId);
  });

  const job = state.jobs.find((j) => j.id === jobId);
  const detail = $('job-detail');
  if (!job || !detail) return;

  const employer = job.employer?.name || 'Okänd arbetsgivare';
  const city = job.workplace_address?.municipality || job.workplace_address?.region || 'Sverige';
  const applyUrl = getJobApplyUrl(job);
  const desc = getJobDesc(job);
  const applyMeta = job._applyMeta || { type: 'web', email: '' };
  const empType = job.employment_type?.label || '';
  const workHours = job.working_hours_type?.label || '';

  detail.innerHTML = `<div class="detail-card">
    <div class="detail-header">
      <div style="flex: 1; min-width: 240px;">
        <h2 class="detail-title">${escapeHtml(job.headline || '')}</h2>
        <p class="detail-employer">${escapeHtml(employer)}</p>
        <div class="detail-pills">
          <span class="badge badge-neutral">${icon('mapPin', 12)} ${escapeHtml(city)}</span>
          <span class="badge badge-neutral">${icon('calendar', 12)} Publicerad ${escapeHtml(formatDateSv(job.publication_date))}</span>
          ${job.application_deadline ? `<span class="badge badge-warn">${icon('clock', 12)} Sista dag ${escapeHtml(formatDateSv(job.application_deadline))}</span>` : ''}
          ${empType ? `<span class="badge badge-neutral">${escapeHtml(empType)}</span>` : ''}
          ${workHours ? `<span class="badge badge-neutral">${escapeHtml(workHours)}</span>` : ''}
          ${
            applyMeta.type === 'email'
              ? `<span class="badge badge-accent">${icon('mail', 12)} E-postansökan: ${escapeHtml(applyMeta.email)}</span>`
              : `<span class="badge badge-success">${icon('globe', 12)} Webbformulär</span>`
          }
        </div>
      </div>
      <div class="row">
        <button type="button" id="detail-apply-ai-btn" class="btn btn-primary">
          ${icon('sparkles', 15)}
          Ansök med AI
        </button>
        ${
          applyMeta.type === 'email' && applyMeta.email
            ? `<button type="button" id="detail-mailto-btn" class="btn btn-secondary">
                ${icon('mail', 15)}
                Skicka e-post
              </button>`
            : ''
        }
        <button type="button" id="detail-open-ext-btn" class="btn btn-secondary">
          ${icon('external', 15)}
          Öppna annons
        </button>
      </div>
    </div>
    <div class="detail-body">${escapeHtml(desc || 'Ingen beskrivning tillgänglig.')}</div>
  </div>`;

  $('detail-apply-ai-btn')?.addEventListener('click', () => openAiModal(job, false));
  $('detail-open-ext-btn')?.addEventListener('click', () => api.openExternal(applyUrl));
  $('detail-mailto-btn')?.addEventListener('click', () => {
    const subj = encodeURIComponent(`Ansökan: ${job.headline || ''}`);
    api.openExternal(`mailto:${applyMeta.email}?subject=${subj}`);
  });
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
                <div style="font-size: 12px; font-weight: 600; color: var(--accent-text); margin-top: 3px;">
                  ${escapeHtml(job.employer?.name || '')} • ${escapeHtml(job.workplace_address?.municipality || '')}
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
    cat: $('auto-cat')?.value || '',
    published: $('auto-published')?.value || 'all',
    limit: Math.max(1, Math.min(20, parseInt($('auto-limit')?.value || '5', 10) || 5)),
    delay: Math.max(1, Math.min(30, parseInt($('auto-delay')?.value || '4', 10) || 4)),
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
    categories: cfg.cat ? [cfg.cat] : [],
    published: cfg.published,
    realisticOnly: cfg.realistic,
    limit: 100
  });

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

async function previewAutoJobs() {
  const listEl = $('auto-preview-list');
  if (!listEl) return;
  listEl.innerHTML = '<div style="font-size:12.5px;color:var(--text-secondary);">Söker matchande annonser...</div>';

  try {
    const res = await fetchBatchQueue();
    if (!res.jobs.length) {
      listEl.innerHTML = `<div class="warn-banner stack" style="gap: 10px;">
        <div>Inga nya webbansökningar kvar efter filtrering. Totalt aktiva: <strong>${res.totalAds}</strong> (CV-filter: ${res.filteredByCv}, redan sökta: ${res.skippedApplied}, e-postjobb: ${res.skippedEmail}).</div>
        <div class="row">
          ${res.filteredByCv > 0 ? '<button type="button" id="auto-recover-cv" class="btn btn-secondary btn-xs">Stäng av CV-filter</button>' : ''}
          ${res.cfg.region ? '<button type="button" id="auto-recover-sweden" class="btn btn-secondary btn-xs">Sök i hela Sverige</button>' : ''}
        </div>
      </div>`;
      $('auto-recover-cv')?.addEventListener('click', () => {
        if ($('auto-realistic')) $('auto-realistic').checked = false;
        previewAutoJobs();
      });
      $('auto-recover-sweden')?.addEventListener('click', () => {
        if ($('auto-region')) $('auto-region').value = '';
        previewAutoJobs();
      });
      return;
    }

    const slice = res.jobs.slice(0, res.cfg.limit);
    listEl.innerHTML =
      `<div class="success-banner">Hittade ${res.jobs.length} nya webbjobb av ${res.totalAds} aktiva (visar nästa ${slice.length} i kön):</div>` +
      slice
        .map(
          (j, idx) => `<div class="qa-item">
            <div style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              <strong>${idx + 1}.</strong> ${escapeHtml(j.headline)} — <span style="color: var(--accent-text);">${escapeHtml(j.employer?.name || '')}</span>
            </div>
            <span style="color: var(--text-muted); font-size: 11.5px; flex-shrink: 0;">${escapeHtml(j.workplace_address?.municipality || '')}</span>
          </div>`
        )
        .join('');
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
    const res = await fetchBatchQueue();
    const queue = res.jobs.slice(0, res.cfg.limit);

    if (!queue.length) {
      appendAutoLog('Inga matchande webbjobb i kön med nuvarande filter.');
      return;
    }

    appendAutoLog(`Startar Auto-Ansökan för ${queue.length} jobb (paus ${res.cfg.delay}s)...`);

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
        appendAutoLog(`Pausar ${res.cfg.delay}s innan nästa ansökan...`);
        await new Promise((r) => setTimeout(r, res.cfg.delay * 1000));
      }
    }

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

function renderAppliedJobs() {
  updateAppliedBadge();
  const statsEl = $('applied-stats');
  const listEl = $('applied-list');
  if (!listEl) return;

  const total = state.appliedJobs.length;
  const sent = state.appliedJobs.filter((x) => isSuccessStatus(x.status)).length;
  const failed = total - sent;
  const rate = total ? Math.round((sent / total) * 100) : 0;

  if (statsEl) {
    statsEl.innerHTML = `
      <div class="stat-card">
        <div class="stat-label">Totalt försökta</div>
        <div class="stat-value">${total}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Skickade / Bekräftade</div>
        <div class="stat-value" style="color: var(--success-text);">${sent}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Misslyckades / Åtgärd</div>
        <div class="stat-value" style="color: var(--warn-text);">${failed}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Lyckandegrad</div>
        <div class="stat-value" style="color: var(--accent-text);">${rate}%</div>
      </div>
    `;
  }

  let items = [...state.appliedJobs];
  if (state.appliedFilter === 'sent') items = items.filter((x) => isSuccessStatus(x.status));
  if (state.appliedFilter === 'failed') items = items.filter((x) => !isSuccessStatus(x.status));

  if (!items.length) {
    listEl.innerHTML = `<div class="card empty-state">
      ${icon('clipboard', 34)}
      <h3>Inga ansökningar i denna vy</h3>
      <p>Skicka din första ansökan från Sök jobb eller Auto-Ansökan så loggas resultat och skärmdumpar här.</p>
    </div>`;
    return;
  }

  listEl.innerHTML = items
    .map((item) => {
      const ok = isSuccessStatus(item.status);
      const badgeCls = ok ? 'badge-success' : item.status === 'manual' ? 'badge-warn' : 'badge-danger';
      const unanswered = Array.isArray(item.unansweredQuestions) ? item.unansweredQuestions : [];

      return `<div class="applied-item">
        <div class="row-between" style="align-items: flex-start;">
          <div>
            <h3 style="margin: 0; font-size: 14.5px; font-weight: 700;">${escapeHtml(item.headline || 'Jobbannons')}</h3>
            <div style="font-size: 12px; color: var(--text-secondary); margin-top: 2px;">
              <strong style="color: var(--accent-text);">${escapeHtml(item.employer || '')}</strong> • ${escapeHtml(formatDateSv(item.appliedAt))}
            </div>
          </div>
          <span class="badge ${badgeCls}">${escapeHtml(item.statusLabel || (ok ? 'Skickad' : 'Ej skickad'))}</span>
        </div>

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

        <div class="row">
          <button type="button" data-snap-id="${escapeHtml(item.jobId)}" class="btn btn-secondary btn-xs">
            ${icon('eye', 13)} Visa bild &amp; logg
          </button>
          <button type="button" data-retry-bg="${escapeHtml(item.jobId)}" class="btn btn-accent-soft btn-xs">
            ${icon('refresh', 13)} Försök igen
          </button>
          <button type="button" data-retry-vis="${escapeHtml(item.jobId)}" class="btn btn-secondary btn-xs">
            ${icon('eye', 13)} Kör synligt
          </button>
          ${
            !ok
              ? `<button type="button" data-report-issue="${escapeHtml(item.jobId)}" class="btn btn-danger-soft btn-xs">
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

  listEl.querySelectorAll('[data-snap-id]').forEach((b) => b.addEventListener('click', () => openSnapshotModal(b.dataset.snapId)));
  listEl.querySelectorAll('[data-retry-bg]').forEach((b) => b.addEventListener('click', () => retryAppliedJob(b.dataset.retryBg, false)));
  listEl.querySelectorAll('[data-retry-vis]').forEach((b) => b.addEventListener('click', () => retryAppliedJob(b.dataset.retryVis, true)));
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

async function retryAppliedJob(jobId, showBrowser) {
  const item = state.appliedJobs.find((x) => x.jobId === jobId);
  if (!item) return;
  showToast(`Kör om ansökan för ${item.headline}...`, 'info');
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
    forceHeadless: !showBrowser
  });
  state.appliedJobs = res.appliedJobs || state.appliedJobs;
  renderAppliedJobs();
  showToast(res.ok ? `${res.statusLabel}: ${item.headline}` : `${res.statusLabel}: ${res.errorReason}`, res.ok ? 'success' : 'warn');
}

async function retryAllFailedJobs() {
  const failed = state.appliedJobs.filter((x) => !isSuccessStatus(x.status));
  if (!failed.length) return showToast('Inga misslyckade ansökningar att köra om.', 'info');
  if (!state.engineReady) return showToast('Webbläsarmotorn är inte redo.', 'error');

  showToast(`Kör om ${failed.length} misslyckade ansökningar...`, 'info');
  for (const item of failed) {
    await retryAppliedJob(item.jobId, false);
    await new Promise((r) => setTimeout(r, 2000));
  }
  showToast('Klar med omkörning!', 'success');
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

  const ac = s.autoConfig || {};
  setVal('auto-q', ac.q || '');
  setVal('auto-region', ac.region ?? DEFAULT_REGION_ID);
  setVal('auto-cat', ac.cat || '');
  setVal('auto-published', ac.published || 'all');
  setVal('auto-limit', ac.limit || 5);
  setVal('auto-delay', ac.delay || 4);
  setChk('auto-realistic', ac.realistic !== false);
  setChk('auto-skip-applied', ac.skipApplied !== false);

  updateCvStatusUI();
  renderCustomQAList();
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

  state.settings = await api.saveSettings({
    autoSubmit: $('admin-auto-submit-toggle')?.checked ?? true,
    showBrowser: $('admin-show-browser-toggle')?.checked ?? false,
    autoReportIssues: $('admin-auto-report-toggle')?.checked ?? true
  });

  updateCvStatusUI();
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
        <div>
          <strong>${escapeHtml(item.q)}</strong>
          <span style="color:var(--text-muted);margin:0 6px;">→</span>
          <span style="color:var(--success-text);font-weight:700;">${escapeHtml(item.a)}</span>
        </div>
        <button type="button" data-del-qa="${idx}" class="btn btn-ghost btn-xs" style="color:var(--danger-text);">
          ${icon('x', 13)}
        </button>
      </div>`
    )
    .join('');

  listEl.querySelectorAll('[data-del-qa]').forEach((b) => {
    b.addEventListener('click', async () => {
      const next = [...(state.profile.customQA || [])];
      next.splice(Number(b.dataset.delQa), 1);
      const saved = await api.saveProfile({ ...state.profile, customQA: next });
      state.profile = saved.profile;
      renderCustomQAList();
    });
  });
}

async function runTraining200Scan() {
  const statusEl = $('train-status');
  const listEl = $('train-questions-list');
  const saveWrap = $('train-save-all-wrap');
  const btn = $('train-scan-btn');

  if (btn) btn.disabled = true;
  if (listEl) listEl.innerHTML = '';
  saveWrap?.classList.add('hidden');
  if (statusEl) statusEl.textContent = 'Hämtar 200 aktuella annonser från Arbetsförmedlingen och analyserar med Gemini...';

  try {
    const res = await api.scanTrainingQuestions({ regions: state.selectedRegions });
    if (statusEl) {
      statusEl.textContent = `Skannade ${res.scannedCount} realistiska annonser (${res.model || 'Gemini'}). Granska och spara till AI-minne:`;
    }
    listEl.innerHTML = (res.questions || [])
      .map(
        (item, i) => `<div class="sub-panel">
          <label for="train-ans-${i}" class="field-label">${escapeHtml(item.question || '')}</label>
          <input type="text" id="train-ans-${i}" data-train-q="${escapeHtml(item.question || '')}" value="${escapeHtml(item.suggestedAnswer || '')}" class="input">
        </div>`
      )
      .join('');
    saveWrap?.classList.remove('hidden');
  } catch (err) {
    if (statusEl) statusEl.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  } finally {
    if (btn) btn.disabled = false;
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
  if ($('ai-regenerate-btn')) $('ai-regenerate-btn').disabled = busy;
  $('ai-cancel-bot-btn')?.classList.toggle('hidden', !busy);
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

  $('ai-modal-title').textContent = isTest ? `Testa ansökan: ${job.headline}` : `Ansök: ${job.headline}`;
  $('ai-modal-sub').textContent = `${job.employer?.name || ''} • ${job.workplace_address?.municipality || ''}`;
  $('ai-letter').value = state.profile.letter || '';
  updateLetterWordCount();

  setModalStatus('Skräddarsyr personligt brev med Gemini AI...', 'info');
  const res = await api.tailorCoverLetter(job);
  if (reqId !== state.modalReqSeq) return; // User switched job or closed modal

  $('ai-letter').value = res.text || state.profile.letter || '';
  updateLetterWordCount();

  if (res.tailored) {
    setModalStatus(`Skräddarsytt brev klart (${res.model || 'Gemini'}). Granska och skicka med Auto-bot.`, 'success');
  } else {
    setModalStatus(`Gemini kunde inte nås (${res.error}). Standardbrevet laddades istället.`, 'warn');
  }
}

async function executeModalAutoApply(showBrowser) {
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
    showBrowser ? 'Öppnar webbläsarfönster och fyller i ansökan...' : 'Kör ansökan i bakgrunden via Auto-Apply bot...',
    'info'
  );

  try {
    const res = await api.runSingleAutoApply({
      job: state.modalJob,
      coverLetter: $('ai-letter')?.value || '',
      forceShowBrowser: showBrowser,
      forceHeadless: !showBrowser
    });
    state.appliedJobs = res.appliedJobs || state.appliedJobs;
    updateAppliedBadge();
    renderJobList();
    if (state.activeView === 'applied') renderAppliedJobs();

    setModalStatus(
      res.ok
        ? `${res.statusLabel} — sparad i Sökta jobb.`
        : `${res.statusLabel}: ${res.errorReason}${res.issueReport ? ' (Felrapport sparad till Antigravity-inkorgen)' : ''}`,
      res.ok ? 'success' : res.requiresManual ? 'warn' : 'error'
    );
    $('ai-report-issue-btn')?.classList.toggle('hidden', !!res.ok);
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
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      switchView('search');
      $('search-q')?.focus();
      $('search-q')?.select();
    } else if ((e.ctrlKey || e.metaKey) && ['1', '2', '3', '4', '5'].includes(e.key)) {
      const views = ['search', 'agent', 'batch', 'applied', 'settings'];
      switchView(views[Number(e.key) - 1]);
    } else if (e.key === 'Escape') {
      $('region-dropdown-menu')?.classList.add('hidden');
      $('cat-dropdown-menu')?.classList.add('hidden');
      if (!state.botActiveInModal) {
        $('ai-modal')?.classList.add('hidden');
      }
      $('snapshot-modal')?.classList.add('hidden');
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
  $('search-submit-btn')?.addEventListener('click', runJobSearch);
  $('search-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runJobSearch(); });
  $('search-published')?.addEventListener('change', runJobSearch);
  $('search-realistic')?.addEventListener('change', runJobSearch);
  $('search-remote')?.addEventListener('change', runJobSearch);
  $('search-reset-btn')?.addEventListener('click', () => {
    if ($('search-q')) $('search-q').value = '';
    state.selectedRegions = [DEFAULT_REGION_ID];
    state.selectedCategories = [];
    if ($('search-published')) $('search-published').value = 'all';
    if ($('search-realistic')) $('search-realistic').checked = true;
    if ($('search-remote')) $('search-remote').checked = false;
    renderFilterDropdowns();
    runJobSearch();
  });

  // AI Matchning
  $('run-agent-btn')?.addEventListener('click', runJobAgent);

  // Batch runner
  $('copy-search-filters-btn')?.addEventListener('click', () => {
    if ($('auto-q')) $('auto-q').value = $('search-q')?.value || '';
    if ($('auto-region')) $('auto-region').value = state.selectedRegions[0] || '';
    if ($('auto-cat')) $('auto-cat').value = state.selectedCategories[0] || '';
    if ($('auto-published')) $('auto-published').value = $('search-published')?.value || 'all';
    if ($('auto-realistic')) $('auto-realistic').checked = $('search-realistic')?.checked ?? true;
    showToast('Hämtade filter från Sök jobb!', 'info');
    previewAutoJobs();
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
  $('retry-all-failed-btn')?.addEventListener('click', retryAllFailedJobs);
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
      updateCvStatusUI();
      showToast(`Laddade upp nytt CV: ${res.cv.name}`, 'success');
    }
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

  $('train-scan-btn')?.addEventListener('click', runTraining200Scan);
  $('train-save-all-btn')?.addEventListener('click', async () => {
    let count = 0;
    for (const inp of document.querySelectorAll('[data-train-q]')) {
      const ans = inp.value.trim();
      const q = inp.dataset.trainQ;
      if (q && ans) {
        await addCustomQA(q, ans);
        count++;
      }
    }
    showToast(`Sparade ${count} svar till AI-minne!`, 'success');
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
  $('open-issue-inbox-btn')?.addEventListener('click', () => api.openIssueInboxFolder());
  $('ai-report-issue-btn')?.addEventListener('click', () => {
    if (state.modalJob?.id) handleReportIssueToAntigravity(state.modalJob.id);
  });

  $('export-backup-btn')?.addEventListener('click', async () => {
    const res = await api.exportBackup();
    if (!res.canceled) showToast('Backup exporterad!', 'success');
  });
  $('import-backup-btn')?.addEventListener('click', async () => {
    try {
      const res = await api.importBackup();
      if (!res.canceled) {
        state.profile = res.profile;
        state.settings = res.settings;
        state.appliedJobs = res.appliedJobs;
        state.cv = res.cv;
        loadSettingsForm();
        updateAppliedBadge();
        showToast('Backup importerad!', 'success');
      }
    } catch (err) {
      showToast(`Kunde inte importera: ${err.message}`, 'error');
    }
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
  $('ai-regenerate-btn')?.addEventListener('click', async () => {
    if (!state.modalJob) return;
    const reqId = ++state.modalReqSeq;
    setModalStatus('Genererar nytt skräddarsytt brev med Gemini...', 'info');
    const res = await api.tailorCoverLetter(state.modalJob);
    if (reqId !== state.modalReqSeq) return;
    $('ai-letter').value = res.text || $('ai-letter').value;
    updateLetterWordCount();
    setModalStatus(res.tailored ? `Nytt brev skapat (${res.model})!` : `Fel: ${res.error}`, res.tailored ? 'success' : 'warn');
  });
  $('ai-copy-btn')?.addEventListener('click', async () => {
    const ok = await copyToClipboard($('ai-letter')?.value || '');
    showToast(ok ? 'Personligt brev kopierat!' : 'Kunde inte kopiera.', ok ? 'success' : 'warn');
  });
  $('ai-open-url-btn')?.addEventListener('click', () => {
    if (state.modalJob) api.openExternal(getJobApplyUrl(state.modalJob));
  });
  $('ai-send-auto-btn')?.addEventListener('click', () => executeModalAutoApply(false));
  $('ai-send-visible-btn')?.addEventListener('click', () => executeModalAutoApply(true));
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

  if ($('app-version-pill')) $('app-version-pill').textContent = `v${info.version} Desktop`;
  if ($('storage-info-text')) {
    $('storage-info-text').textContent = `Data sparas lokalt i ${info.userDataDir}${
      info.encryptedSecrets ? ' (API-nyckel, lösenord och personnummer är Windows-krypterade).' : '.'
    }`;
  }

  applyTheme(state.settings.theme || 'dark');
  renderFilterDropdowns();
  populateStaticSelects();
  loadSettingsForm();
  updateAppliedBadge();
  bindEvents();

  // Live background checks
  refreshEngineStatus();
  refreshIssueInboxStatus();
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
}

init().catch((err) => {
  console.error('Init failed:', err);
  showToast(`Startfel: ${err.message}`, 'error');
});
