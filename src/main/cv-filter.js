// Dynamic CV Realism Filter — filters job ads based on candidate profile & qualifications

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
  /\bhandläggare\b/i, /\bproduktionsplanerare/i, /\bveterinär/i, /\boptiker/i,
  /\bjurist\b/i, /\badvokat\b/i, /\bredovisningsekonom/i,
  /\belektriker\b/i, /\brörmokare\b/i, /\bvvs-montör/i, /\bsnickare\b/i,
  /\bsvetsare\b/i, /\bcnc-operatör/i, /\bmekaniker\b/i, /\btekniker\b/i,
  /\blastbilschaufför/i, /\bbusschaufför/i, /\byrkesförare/i, /\bce-chaufför/i,
  /\btaxiförare/i, /\bväktare\b/i, /\bordningsvakt/i, /\bfastighetsskötare/i,
  /\bphd\b/i, /\bdoktorand/i, /\bforskare\b/i, /\bpostdoc\b/i, /\bprofessor\b/i,
  /\bsenior\b/i, /\blead\b/i, /\bhead of\b/i, /\bprincipal\b/i
];

const FRIENDLY_TITLE_HINTS = /(butik|kassa|service|kundtjänst|kundservice|reception|hotell|restaurang|café|barista|servit|disk|städ|lager|plock|pack|extrajobb|sommarjobb|timvikarie|assistent|värd|värdinna|medarbetare)/i;

const STRICT_DEGREE_OR_EXPERIENCE = /(krav på (högskole|universitets)utbildning|legitimerad|minst (5|6|7|8|10) års erfarenhet)/i;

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

export function isJobRealisticForProfile(job, profile = {}) {
  if (!job) return false;
  const title = (job.headline || '').toLowerCase();
  const occ = (job.occupation?.label || '').toLowerCase();
  const combinedTitle = `${title} ${occ}`;
  const desc = getJobDescriptionText(job).toLowerCase();

  for (const rx of BLOCKED_TITLE_PATTERNS) {
    if (rx.test(combinedTitle)) return false;
  }

  if (hasNoLicense(profile.license) && job.driving_license_required === true) {
    return false;
  }

  if (hasNoForklift(profile.forklift) && /\btruckförare\b/i.test(combinedTitle)) {
    return false;
  }

  if (FRIENDLY_TITLE_HINTS.test(combinedTitle)) return true;

  if (STRICT_DEGREE_OR_EXPERIENCE.test(desc)) {
    return false;
  }

  return true;
}
