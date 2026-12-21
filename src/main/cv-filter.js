// Dynamic CV Realism Filter & Swedish ATS Platform Compatibility Detector

const BLOCKED_TITLE_PATTERNS = [
  /\bsjukskötersk/i, /\bläkare\b/i, /\böverläkare/i, /\bdistriktsläkare/i,
  /\btandläkare/i, /\bapotekare/i, /\bpsykolog\b/i, /\bfysioterapeut/i,
  /\barbetsterapeut/i, /\bsocionom/i, /\bkurator\b/i, /\bbarnmorska/i,
  /\blärare\b/i, /\bförskollärare/i, /\bspeciallärare/i, /\brektor\b/i,
  /\bingenjör/i, /\bcivilingenjör/i, /\bengineer\b/i, /\bengineering\b/i,
  /\bsoftware\b/i, /\bdeveloper\b/i, /\butvecklare\b/i, /\barkitekt\b/i,
  /\bsystemutvecklare/i, /\bfullstack/i, /\bbackend\b/i, /\bfrontend\b/i,
  /\bdevops\b/i, /\bdata scientist/i, /\bmanager\b/i, /\bdirector\b/i,
  /\bvd\b/i, /\b[a-zåäö]+chef\b/i, /\bchef\b/i,
  /\bprojektledare/i, /\bcontroller\b/i, /\brevisor\b/i,
  /\bsocialsekreterare/i, /\bbiomedicinsk analytiker/i, /\bstödpedagog/i,
  /\bhandläggare\b/i, /\bproduktionsplanerare/i, /\bveterinär/i, /\boptiker\b/i,
  /\bjurist\b/i, /\badvokat\b/i, /\bredovisningsekonom/i,
  /\belektriker\b/i, /\brörmokare\b/i, /\bvvs-montör/i, /\bsnickare\b/i,
  /\bsvetsare\b/i, /\bcnc-operatör/i, /\bmekaniker\b/i, /\btekniker\b/i,
  /\blastbilschaufför/i, /\bbusschaufför/i, /\byrkesförare/i, /\bce-chaufför/i,
  /\btaxiförare/i, /\bväktare\b/i, /\bordningsvakt/i, /\bfastighetsskötare/i,
  /\bphd\b/i, /\bdoktorand/i, /\bforskare\b/i, /\bpostdoc\b/i, /\bprofessor\b/i,
  /\bsenior\b/i, /\blead\b/i, /\bhead of\b/i, /\bprincipal\b/i
];

const FRIENDLY_TITLE_HINTS =
  /(butik|kassa|service|kundtjänst|kundservice|reception|hotell|restaurang|café|barista|servit|disk|städ|lager|plock|pack|extrajobb|sommarjobb|timvikarie|assistent|värd|värdinna|medarbetare)/i;

const STRICT_DEGREE_OR_EXPERIENCE =
  /(krav på (högskole|universitets)utbildning|legitimerad|minst (5|6|7|8|10) års erfarenhet)/i;

export function getJobDescriptionText(job) {
  if (!job) return '';
  return job.description?.text || job.description?.text_formatted || '';
}

export function hasNoLicense(license) {
  const val = String(license || '').toLowerCase();
  return !val || val.includes('inget') || val.includes('nej') || val === 'none';
}

export function hasNoForklift(forklift) {
  const val = String(forklift || '').toLowerCase();
  return !val || val.includes('inget') || val.includes('nej') || val === 'none';
}

export function parseKeywordList(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((s) => String(s || '').trim().toLowerCase())
      .filter((s) => s.length >= 2);
  }
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2);
}

export function isJobRealisticForProfile(job, profile = {}, settings = {}) {
  if (!job) return false;
  const title = (job.headline || '').toLowerCase();
  const occ = (job.occupation?.label || '').toLowerCase();
  const combinedTitle = `${title} ${occ}`;
  const desc = getJobDescriptionText(job).toLowerCase();

  const excludeWords = parseKeywordList(
    settings?.customExcludeKeywords?.length ? settings.customExcludeKeywords : profile?.customExcludeKeywords
  );
  if (excludeWords.length) {
    const haystack = `${combinedTitle} ${desc.slice(0, 1400)}`;
    if (excludeWords.some((kw) => haystack.includes(kw))) {
      return false;
    }
  }

  if (hasNoLicense(profile.license) && job.driving_license_required === true) {
    return false;
  }

  if (hasNoForklift(profile.forklift) && /\btruckförare\b/i.test(combinedTitle)) {
    return false;
  }

  const includeWords = parseKeywordList(
    settings?.customIncludeKeywords?.length ? settings.customIncludeKeywords : profile?.customIncludeKeywords
  );
  if (includeWords.length && includeWords.some((kw) => combinedTitle.includes(kw))) {
    return true;
  }

  // If the candidate has a secondary CV profile (e.g., IT-Security / Tech) whose keywords match
  // the job title/occupation, allow entry/junior tech & security titles through while still
  // blocking clearly senior/manager/architect/licensed roles.
  const seniorGuardRx =
    /\b(senior|lead|head of|principal|staff|architect|arkitekt|manager|director|vd|ciso|cto|cio|chef|[a-zåäö]+chef|läkare|sjukskötersk|jurist|advokat|phd|professor)\b/i;
  if (Array.isArray(profile?.cvProfiles) && profile.cvProfiles.length && !seniorGuardRx.test(combinedTitle)) {
    const fieldLabel = String(job.occupation_field?.label || '').toLowerCase();
    const titleAndField = `${combinedTitle} ${fieldLabel}`;
    const matchedProfile = profile.cvProfiles.some((cp) => {
      const kws = Array.isArray(cp?.keywords) ? cp.keywords : parseKeywordList(cp?.keywords);
      return kws.some((kw) => {
        const clean = String(kw || '').trim().toLowerCase();
        if (clean.length < 2) return false;
        if (clean.length <= 4 || /^[a-z0-9]+$/i.test(clean)) {
          const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`(?<![a-zåäö0-9])${esc}(?![a-zåäö0-9])`, 'i').test(titleAndField);
        }
        return titleAndField.includes(clean);
      });
    });
    if (matchedProfile && !STRICT_DEGREE_OR_EXPERIENCE.test(desc)) {
      return true;
    }
  }

  for (const rx of BLOCKED_TITLE_PATTERNS) {
    if (rx.test(combinedTitle)) return false;
  }

  if (FRIENDLY_TITLE_HINTS.test(combinedTitle)) return true;

  if (STRICT_DEGREE_OR_EXPERIENCE.test(desc)) {
    return false;
  }

  return true;
}

/**
 * Identify the ATS platform behind a job posting so the UI can show compatibility badges
 * (auto-apply ready vs. Handover recommended vs. email draft).
 */
export function detectAtsPlatform(job) {
  const apply = job?._applyMeta || job?.application_details || {};
  const type = apply.type || (apply.url ? 'web' : apply.email ? 'email' : 'platsbanken');
  const rawUrl = String(apply.url || job?.application_details?.url || job?.webpage_url || '').toLowerCase();

  if (type === 'email' && !job?.application_details?.url) {
    return { id: 'email', label: 'E-post', compat: 'email', hint: 'Använd .eml-utkast med bifogat CV eller Gmail' };
  }
  if (/axfood\.se|successfactors\.(eu|com)|jobb\.lidl\.se/i.test(rawUrl)) {
    return { id: 'successfactors', label: 'Axfood / SF', compat: 'auto', hint: 'Fullt stöd för automatisk ansökan' };
  }
  if (/teamtailor\.com/i.test(rawUrl)) {
    return { id: 'teamtailor', label: 'Teamtailor', compat: 'auto', hint: 'Fullt stöd för automatisk ansökan' };
  }
  if (/varbi\.com/i.test(rawUrl)) {
    return {
      id: 'varbi',
      label: 'Varbi',
      compat: 'handover',
      hint: 'Använder ofta Cloudflare-verifiering — använd "Fyll i & låt mig slutföra" eller sparad Varbi-session'
    };
  }
  if (/reachmee\.com/i.test(rawUrl)) {
    return { id: 'reachmee', label: 'ReachMee', compat: 'auto', hint: 'Stöd för flerstegsformulär & sparad session' };
  }
  if (/jobylon\.com/i.test(rawUrl)) {
    return { id: 'jobylon', label: 'Jobylon', compat: 'auto', hint: 'Fullt stöd för automatisk ansökan' };
  }
  if (/myworkdayjobs\.com|workday\.com/i.test(rawUrl)) {
    return { id: 'workday', label: 'Workday', compat: 'handover', hint: 'Kräver ofta konto — rekommenderar Handover' };
  }
  if (/recruto\.se/i.test(rawUrl)) {
    return { id: 'recruto', label: 'Recruto', compat: 'auto', hint: 'Stöd för automatisk ansökan' };
  }
  if (/grade\.com|varbi|mynetworkglobal\.com|ponty-system\.se|talentech|workbuster/i.test(rawUrl)) {
    return { id: 'ats', label: 'ATS-portal', compat: 'auto', hint: 'Standard svenskt rekryteringssystem' };
  }
  if (/smartrecruiters\.com|greenhouse\.io|lever\.co|ashbyhq\.com|harri\.com/i.test(rawUrl)) {
    return { id: 'global-ats', label: 'Global ATS', compat: 'auto', hint: 'Modernt webbformulär' };
  }
  if (/arbetsformedlingen\.se/i.test(rawUrl)) {
    return { id: 'platsbanken', label: 'Platsbanken', compat: 'web', hint: 'Öppnar Platsbanken för vidare ansökan' };
  }
  return { id: 'web', label: 'Webbformulär', compat: 'auto', hint: 'Externt webbformulär' };
}
