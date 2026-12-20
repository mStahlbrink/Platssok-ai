// PlatsSök AI — AI-Träning 2.0 Service
// - Curated 28-question Swedish ATS Core Readiness Pack (grouped by category)
// - Auto-harvest of unanswered questions from past applied history
// - AI-minne duplicate & Ja/Nej contradiction detector

export const TRAINING_CATEGORIES = [
  'Skift & Tillgänglighet',
  'Krav & Behörigheter',
  'Erfarenhet & Verktyg',
  'Praktiskt & Pendling'
];

export const SWEDISH_ATS_CORE_QUESTIONS = [
  // ---- Skift & Tillgänglighet ----
  {
    id: 'core_fulltime',
    category: 'Skift & Tillgänglighet',
    question: 'Kan du arbeta heltid (100%)?',
    matchRx: /heltid|100\s*%/i,
    quickOptions: ['Ja', 'Nej', 'Endast deltid'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_parttime',
    category: 'Skift & Tillgänglighet',
    question: 'Kan du arbeta deltid eller extra vid behov?',
    matchRx: /deltid|extra(\s+vid\s+behov)?|behovsanst|timvikar/i,
    quickOptions: ['Ja', 'Nej', 'Endast heltid'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_evenings',
    category: 'Skift & Tillgänglighet',
    question: 'Kan du arbeta kvällar?',
    matchRx: /kväll/i,
    quickOptions: ['Ja', 'Nej'],
    profileCheck: (p) => (p.shiftEvening ? p.shiftEvening : ''),
    suggest: (p) => (p.shiftEvening === 'Nej' ? 'Nej' : 'Ja')
  },
  {
    id: 'core_weekends',
    category: 'Skift & Tillgänglighet',
    question: 'Kan du arbeta helger?',
    matchRx: /helg/i,
    quickOptions: ['Ja', 'Nej'],
    profileCheck: (p) => (p.shiftWeekend ? p.shiftWeekend : ''),
    suggest: (p) => (p.shiftWeekend === 'Nej' ? 'Nej' : 'Ja')
  },
  {
    id: 'core_early_morning',
    category: 'Skift & Tillgänglighet',
    question: 'Kan du arbeta tidiga morgnar (från ca kl 06)?',
    matchRx: /tidig\w*\s+morgon|kl\.?\s*0?6/i,
    quickOptions: ['Ja', 'Nej'],
    profileCheck: (p) => (p.shiftEarlyMorning ? p.shiftEarlyMorning : ''),
    suggest: (p) => (p.shiftEarlyMorning === 'Nej' ? 'Nej' : 'Ja')
  },
  {
    id: 'core_nights',
    category: 'Skift & Tillgänglighet',
    question: 'Kan du arbeta nattskift?',
    matchRx: /\bnatt(skift|arbete|tid)?\b/i,
    quickOptions: ['Ja', 'Nej'],
    suggest: () => 'Nej'
  },
  {
    id: 'core_holidays',
    category: 'Skift & Tillgänglighet',
    question: 'Kan du arbeta röda dagar och storhelger?',
    matchRx: /röda\s+dagar|storhelg|helgdag/i,
    quickOptions: ['Ja', 'Nej'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_summer',
    category: 'Skift & Tillgänglighet',
    question: 'Kan du arbeta hela sommarperioden (juni–augusti)?',
    matchRx: /sommar|juni|juli|augusti|semesterperiod/i,
    quickOptions: ['Ja', 'Nej', 'Delar av sommaren'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_notice_period',
    category: 'Skift & Tillgänglighet',
    question: 'Hur lång uppsägningstid har du idag?',
    matchRx: /uppsägningstid|börja\s+arbeta|tillträde/i,
    quickOptions: ['Ingen (kan börja omgående)', '1 månad', '2 månader', '3 månader'],
    profileCheck: (p) => (p.startDate && /omgående/i.test(p.startDate) ? 'Ingen (kan börja omgående)' : ''),
    suggest: (p) => (p.startDate && /omgående/i.test(p.startDate) ? 'Ingen (kan börja omgående)' : p.startDate || 'Ingen (kan börja omgående)')
  },

  // ---- Krav & Behörigheter ----
  {
    id: 'core_over18',
    category: 'Krav & Behörigheter',
    question: 'Är du minst 18 år gammal?',
    matchRx: /minst\s+18|över\s+18|fyllt\s+18|18\s*år/i,
    quickOptions: ['Ja', 'Nej'],
    profileCheck: (p) => {
      const a = parseInt(p.age, 10);
      return Number.isFinite(a) ? (a >= 18 ? 'Ja' : 'Nej') : '';
    },
    suggest: (p) => {
      const a = parseInt(p.age, 10);
      return Number.isFinite(a) && a < 18 ? 'Nej' : 'Ja';
    }
  },
  {
    id: 'core_over20',
    category: 'Krav & Behörigheter',
    question: 'Är du minst 20 år gammal (t.ex. Systembolaget/spel/alkohol)?',
    matchRx: /minst\s+20|över\s+20|fyllt\s+20|20\s*år/i,
    quickOptions: ['Ja', 'Nej'],
    profileCheck: (p) => {
      const a = parseInt(p.age, 10);
      return Number.isFinite(a) ? (a >= 20 ? 'Ja' : 'Nej') : '';
    },
    suggest: (p) => {
      const a = parseInt(p.age, 10);
      return Number.isFinite(a) && a < 20 ? 'Nej' : 'Ja';
    }
  },
  {
    id: 'core_criminal_record',
    category: 'Krav & Behörigheter',
    question: 'Kan du uppvisa ett godkänt utdrag ur belastningsregistret?',
    matchRx: /belastningsregistr|belastningsregister|ostraffad|bakgrundskontroll|brottsregistr|brottsregister/i,
    quickOptions: ['Ja', 'Nej'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_swedish',
    category: 'Krav & Behörigheter',
    question: 'Talar och skriver du svenska obehindrat?',
    matchRx: /svenska.*(tal|skrift|obehindrat|flytande)/i,
    quickOptions: ['Ja', 'Grundläggande', 'Nej'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_english',
    category: 'Krav & Behörigheter',
    question: 'Talar och skriver du engelska obehindrat?',
    matchRx: /engelska/i,
    quickOptions: ['Ja', 'Grundläggande', 'Nej'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_highschool',
    category: 'Krav & Behörigheter',
    question: 'Har du avslutad gymnasieutbildning?',
    matchRx: /gymnasie|gymnasium|högsta\s+utbildning/i,
    quickOptions: ['Ja', 'Pågående', 'Nej'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_student',
    category: 'Krav & Behörigheter',
    question: 'Studerar du just nu eller har annan huvudsaklig sysselsättning?',
    matchRx: /studera|student|annan\s+huvudsaklig\s+sysselsättning|50\s*%\s*stud/i,
    quickOptions: ['Nej', 'Ja, studerar', 'Ja, annat jobb'],
    suggest: () => 'Nej'
  },
  {
    id: 'core_references',
    category: 'Krav & Behörigheter',
    question: 'Kan du lämna två arbetsreferenser vid förfrågan?',
    matchRx: /referens/i,
    quickOptions: ['Ja, vid förfrågan', 'Nej'],
    suggest: () => 'Ja, vid förfrågan'
  },

  // ---- Erfarenhet & Verktyg ----
  {
    id: 'core_pos_cash',
    category: 'Erfarenhet & Verktyg',
    question: 'Har du erfarenhet av kassa- och betalningshantering?',
    matchRx: /kassavana|kassahantering|kassa(system)?/i,
    quickOptions: ['Ja', 'Lite erfarenhet', 'Nej'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_customer_service',
    category: 'Erfarenhet & Verktyg',
    question: 'Har du tidigare erfarenhet av kundservice eller kundbemötande?',
    matchRx: /kundservice|kundtjänst|kundbemötande|serviceyrke/i,
    quickOptions: ['Ja, över 1 år', 'Ja, under 1 år', 'Nej'],
    profileCheck: (p) => (p.salesServiceExp ? p.salesServiceExp : ''),
    suggest: (p) => (p.salesServiceExp && !/ingen/i.test(p.salesServiceExp) ? 'Ja, över 1 år' : 'Ja')
  },
  {
    id: 'core_computer_skills',
    category: 'Erfarenhet & Verktyg',
    question: 'Har du god datorvana (t.ex. Office, e-post, affärssystem)?',
    matchRx: /datorvana|office|excel|systemvana/i,
    quickOptions: ['Ja, god datorvana', 'Grundläggande', 'Nej'],
    suggest: () => 'Ja, god datorvana'
  },
  {
    id: 'core_physical_lifting',
    category: 'Erfarenhet & Verktyg',
    question: 'Klarar du av fysiskt arbete, stående pass och lyft i arbetet?',
    matchRx: /fysisk|tunga\s+lyft|stå\s+och\s+gå|lyfta/i,
    quickOptions: ['Ja', 'Nej'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_food_alcohol_tobacco',
    category: 'Erfarenhet & Verktyg',
    question: 'Kan du hantera livsmedel, alkohol, tobak och spel i butik/restaurang?',
    matchRx: /livsmedel|alkohol|tobak|spel|hantera\s+mat/i,
    quickOptions: ['Ja', 'Nej'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_warehouse',
    category: 'Erfarenhet & Verktyg',
    question: 'Har du tidigare erfarenhet av lager, orderplock eller packning?',
    matchRx: /lager|orderplock|plock\s+och\s+pack|logistik/i,
    quickOptions: ['Ja', 'Nej, men lär mig snabbt'],
    suggest: () => 'Nej, men lär mig snabbt'
  },

  // ---- Praktiskt & Pendling ----
  {
    id: 'core_own_car',
    category: 'Praktiskt & Pendling',
    question: 'Har du tillgång till egen bil?',
    matchRx: /egen\s+bil|tillgång\s+till\s+bil/i,
    quickOptions: ['Nej', 'Ja'],
    profileCheck: (p) => {
      const lic = String(p.license || '').toLowerCase();
      return !lic || lic.includes('inget') ? 'Nej' : '';
    },
    suggest: (p) => {
      const lic = String(p.license || '').toLowerCase();
      return !lic || lic.includes('inget') ? 'Nej' : 'Ja';
    }
  },
  {
    id: 'core_commute',
    category: 'Praktiskt & Pendling',
    question: 'Kan du ta dig till arbetsplatsen i tid även tidiga morgnar/kvällar?',
    matchRx: /ta\s+dig\s+till\s+arbetsplats|pendla|kollektivtrafik|resväg/i,
    quickOptions: ['Ja', 'Beror på ort'],
    suggest: () => 'Ja'
  },
  {
    id: 'core_housing',
    category: 'Praktiskt & Pendling',
    question: 'Kan du ordna eget boende om jobbet ligger på annan ort?',
    matchRx: /eget\s+boende|ordna\s+boende|flytta\s+till/i,
    quickOptions: ['Nej, söker lokalt/pendlingsavstånd', 'Ja'],
    jobSpecific: true,
    suggest: () => 'Nej, söker lokalt/pendlingsavstånd'
  },
  {
    id: 'core_worked_here_before',
    category: 'Praktiskt & Pendling',
    question: 'Har du tidigare varit anställd hos arbetsgivaren?',
    matchRx: /tidigare\s+(varit\s+)?anställd|arbetat\s+hos\s+oss\s+tidigare/i,
    quickOptions: ['Nej', 'Ja'],
    suggest: () => 'Nej'
  },
  {
    id: 'core_desired_hours',
    category: 'Praktiskt & Pendling',
    question: 'Vilken sysselsättningsgrad / hur många timmar per vecka önskar du arbeta?',
    matchRx: /sysselsättningsgrad|hur\s+många\s+timmar|omfattning/i,
    quickOptions: ['Heltid (100%)', '75–100%', 'Deltid (50–75%)', 'Flexibel (deltid eller heltid)'],
    suggest: () => 'Flexibel (deltid eller heltid)'
  }
];

function normText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[?!.:,;()*"'–—-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function classifyPolarAnswer(answer) {
  const a = normText(answer);
  if (!a) return 'other';
  if (/^(ja|yes|absolut|självklart|gärna)\b/.test(a)) return 'yes';
  if (/^(nej|no|inget|ingen|inte|aldrig)\b/.test(a)) return 'no';
  return 'other';
}

const TOPIC_BUCKETS = [
  { id: 'weekends', label: 'Helgarbete', rx: /\bhelg(er|skift|arbete)?\b/i },
  { id: 'evenings', label: 'Kvällsarbete', rx: /\bkväll(ar|sskift|stid)?\b/i },
  { id: 'nights', label: 'Nattarbete', rx: /\bnatt(skift|arbete|tid)?\b/i },
  { id: 'early', label: 'Tidig morgon', rx: /tidig\w*\s+morgon|kl\.?\s*0?6/i },
  { id: 'license', label: 'Körkort', rx: /\bb-?körkort\b|\bkörkort\b/i },
  { id: 'forklift', label: 'Truckkort', rx: /\btruckkort\b|\btruck\b/i },
  { id: 'car', label: 'Egen bil', rx: /\begen\s+bil\b|tillgång\s+till\s+bil/i },
  { id: 'criminal', label: 'Belastningsregister', rx: /belastningsregistr|belastningsregister|ostraffad|bakgrundskontroll/i },
  { id: 'swedish', label: 'Svenska språket', rx: /\bsvenska\b/i },
  { id: 'english', label: 'Engelska språket', rx: /\bengelska\b/i },
  { id: 'cashier', label: 'Kassavana', rx: /\bkassa(vana|hantering|system)?\b/i },
  { id: 'physical', label: 'Fysiskt arbete / lyft', rx: /\bfysisk|tunga\s+lyft/i },
  { id: 'references', label: 'Referenser', rx: /\breferens/i },
  { id: 'student', label: 'Studier', rx: /\bstudera|student\b/i },
  { id: 'workpermit', label: 'Arbetstillstånd', rx: /arbetstillstånd|rätt\s+att\s+arbeta/i },
  { id: 'over18', label: 'Ålder 18+', rx: /\b18\s*år|över\s+18|minst\s+18/i },
  { id: 'over20', label: 'Ålder 20+', rx: /\b20\s*år|över\s+20|minst\s+20/i }
];

function tokenJaccard(a, b) {
  const stop = new Set(['du', 'att', 'och', 'i', 'på', 'för', 'en', 'ett', 'har', 'kan', 'är', 'om', 'med', 'av', 'till', 'som', 'det', 'den']);
  const toSet = (s) =>
    new Set(
      normText(s)
        .split(' ')
        .filter((w) => w.length >= 2 && !stop.has(w))
    );
  const sa = toSet(a);
  const sb = toSet(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const w of sa) {
    if (sb.has(w)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union ? inter / union : 0;
}

/**
 * Evaluate coverage across the 28-question Swedish ATS Core Readiness Pack.
 */
export function computeAtsReadiness(profile = {}) {
  const qa = Array.isArray(profile?.customQA) ? profile.customQA : [];
  const items = SWEDISH_ATS_CORE_QUESTIONS.map((q) => {
    const matchedQa = qa.find((entry) => q.matchRx.test(String(entry?.q || '')) && String(entry?.a || '').trim());
    const fromProfile = !matchedQa && typeof q.profileCheck === 'function' ? q.profileCheck(profile) : '';
    const currentAnswer = matchedQa ? String(matchedQa.a).trim() : String(fromProfile || '').trim();
    const covered = Boolean(currentAnswer);
    return {
      id: q.id,
      category: q.category,
      question: q.question,
      quickOptions: q.quickOptions || ['Ja', 'Nej'],
      jobSpecific: !!q.jobSpecific,
      covered,
      coveredBy: matchedQa ? 'qa' : fromProfile ? 'profile' : 'none',
      currentAnswer,
      suggestedAnswer: currentAnswer || (typeof q.suggest === 'function' ? q.suggest(profile) : 'Ja')
    };
  });

  const coveredCount = items.filter((i) => i.covered).length;
  const totalCount = items.length;
  const percent = totalCount ? Math.round((coveredCount / totalCount) * 100) : 0;
  return { coveredCount, totalCount, percent, items };
}

/**
 * Harvest unanswered screening questions from past applied-job history that aren't yet saved or dismissed.
 */
export function harvestUnansweredFromHistory(appliedJobs = [], profile = {}, dismissed = []) {
  const qa = Array.isArray(profile?.customQA) ? profile.customQA : [];
  const dismissedNorm = new Set((Array.isArray(dismissed) ? dismissed : []).map(normText));
  const qaNorms = qa.map((x) => normText(x?.q || ''));

  const byNorm = new Map();
  for (const job of Array.isArray(appliedJobs) ? appliedJobs : []) {
    const list = Array.isArray(job?.unansweredQuestions) ? job.unansweredQuestions : [];
    for (const rawQ of list) {
      const qObj = typeof rawQ === 'string' ? { question: rawQ, options: [] } : rawQ;
      const qText = String(qObj?.question || '').replace(/\s+/g, ' ').trim();
      if (qText.length < 4) continue;
      const key = normText(qText);
      if (!key || dismissedNorm.has(key)) continue;
      if (qaNorms.some((existing) => existing === key || tokenJaccard(existing, key) >= 0.72)) continue;

      if (!byNorm.has(key)) {
        byNorm.set(key, {
          question: qText,
          options: Array.isArray(qObj?.options) ? qObj.options.slice(0, 8) : [],
          category: categorizeQuestionText(qText),
          source: 'history',
          employers: new Set(job.employer ? [job.employer] : []),
          count: 1
        });
      } else {
        const entry = byNorm.get(key);
        entry.count++;
        if (job.employer) entry.employers.add(job.employer);
        if (!entry.options.length && Array.isArray(qObj?.options)) {
          entry.options = qObj.options.slice(0, 8);
        }
      }
    }
  }

  return [...byNorm.values()]
    .map((x) => ({
      question: x.question,
      options: x.options,
      category: x.category,
      source: 'history',
      count: x.count,
      sampleEmployer: [...x.employers][0] || ''
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);
}

export function categorizeQuestionText(text) {
  const s = String(text || '').toLowerCase();
  if (/skift|helg|kväll|natt|morgon|dagtid|sommar|period|heltid|deltid|timmar|sysselsättningsgrad|uppsägning|tillträde|börja/i.test(s)) {
    return 'Skift & Tillgänglighet';
  }
  if (/körkort|truck|18\s*år|20\s*år|16\s*år|ålder|belastningsregister|utdrag|arbetstillstånd|svenska|engelska|språk|gymnasie|utbildning|studer|referens|betyg/i.test(s)) {
    return 'Krav & Behörigheter';
  }
  if (/erfarenhet|kassa|kundservice|sälj|butik|lager|plock|dator|office|excel|fysisk|lyft|livsmedel|alkohol|tobak|restaurang|hotell|städ/i.test(s)) {
    return 'Erfarenhet & Verktyg';
  }
  return 'Praktiskt & Pendling';
}

/**
 * Detect duplicates and contradictory Ja/Nej entries inside profile.customQA.
 */
export function detectCustomQAConflicts(customQA = []) {
  const list = Array.isArray(customQA) ? customQA : [];
  const duplicates = [];
  const conflicts = [];

  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a?.q) continue;
    const normA = normText(a.q);
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j];
      if (!b?.q) continue;
      const normB = normText(b.q);
      const sim = normA === normB ? 1 : tokenJaccard(normA, normB);
      if (sim >= 0.72) {
        const polA = classifyPolarAnswer(a.a);
        const polB = classifyPolarAnswer(b.a);
        if (polA !== 'other' && polB !== 'other' && polA !== polB) {
          conflicts.push({
            topic: 'Motsägande svar',
            indexA: i,
            indexB: j,
            qA: a.q,
            aA: a.a,
            qB: b.q,
            aB: b.a
          });
        } else {
          duplicates.push({
            indexA: i,
            indexB: j,
            qA: a.q,
            aA: a.a,
            qB: b.q,
            aB: b.a
          });
        }
      }
    }
  }

  // Topic-level contradiction check (e.g. "Kan du jobba helg?" = Ja vs "Helger" = Nej)
  for (const topic of TOPIC_BUCKETS) {
    const yesIdx = [];
    const noIdx = [];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (!entry?.q || !topic.rx.test(entry.q)) continue;
      // Avoid false conflict when a single question combines multiple topics like "skift, kvällar och helger" vs a specific "natt" question
      const pol = classifyPolarAnswer(entry.a);
      if (pol === 'yes') yesIdx.push(i);
      else if (pol === 'no') noIdx.push(i);
    }
    if (yesIdx.length && noIdx.length) {
      const i = yesIdx[0];
      const j = noIdx[0];
      const alreadyListed = conflicts.some(
        (c) => (c.indexA === i && c.indexB === j) || (c.indexA === j && c.indexB === i)
      );
      if (!alreadyListed) {
        conflicts.push({
          topic: topic.label,
          indexA: i,
          indexB: j,
          qA: list[i].q,
          aA: list[i].a,
          qB: list[j].q,
          aB: list[j].a
        });
      }
    }
  }

  return { duplicates, conflicts };
}
