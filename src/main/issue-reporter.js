// Sanitized Diagnostic Issue Reporter for PlatsSök AI -> Antigravity Triage
// Never writes passwords, API keys, personnummer, emails, phone numbers, or cover letters to reports.

import fs from 'node:fs';
import path from 'node:path';

const EMAIL_RX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RX = /(?:\+46|0)\s*(?:7\d|\d{1,3})[\s-]?\d{2,3}[\s-]?\d{2}[\s-]?\d{2}/g;
const PNR_RX = /\b(?:19|20)?\d{6}[-+]?\d{4}\b/g;
const API_KEY_RX = /\b(?:AIza[0-9A-Za-z_-]{15,}|AQ\.[0-9A-Za-z._-]{15,})\b/g;

export function sanitizeText(str) {
  return String(str == null ? '' : str)
    .replace(API_KEY_RX, '[REDACTED_KEY]')
    .replace(EMAIL_RX, '[REDACTED_EMAIL]')
    .replace(PNR_RX, '[REDACTED_ID]')
    .replace(PHONE_RX, '[REDACTED_PHONE]');
}

function sanitizeArray(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map((item) => {
    if (typeof item === 'string') return sanitizeText(item);
    if (item && typeof item === 'object') {
      return {
        question: sanitizeText(item.question || ''),
        type: String(item.type || ''),
        required: Boolean(item.required),
        options: Array.isArray(item.options) ? item.options.slice(0, 20).map((o) => sanitizeText(o)) : [],
        answered: Boolean(item.answered),
        validationError: sanitizeText(item.validationError || ''),
        reason: sanitizeText(item.reason || '')
      };
    }
    return '';
  });
}

function slugify(str) {
  return String(str || 'issue')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'issue';
}

export function resolveDefaultInboxDir({ rootDir, documentsDir, userDataDir, isPackaged }) {
  if (!isPackaged && rootDir) {
    return path.join(rootDir, 'issue-reports');
  }
  if (documentsDir) {
    const workspaceProject = path.join(documentsDir, 'Antigravity projects', 'platssok');
    if (fs.existsSync(workspaceProject)) {
      return path.join(workspaceProject, 'issue-reports');
    }
  }
  return path.join(userDataDir, 'issue-reports');
}

export function shouldAutoReportFailure({ status, requiresManual, cancelled, handoverCompleted }) {
  if (cancelled || handoverCompleted) return false;
  if (requiresManual || status === 'manual') return false;
  return status === 'failed';
}

export function buildSanitizedDiagnosticReport({
  appVersion = '4.0.0',
  engineVersion = '4.1',
  job = {},
  result = {},
  screenshotFileName = ''
}) {
  let atsHost = '';
  try {
    if (job.url) atsHost = new URL(job.url).hostname;
  } catch {}

  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    appVersion,
    engineVersion,
    job: {
      id: String(job.jobId || job.id || ''),
      headline: sanitizeText(job.headline || ''),
      employer: sanitizeText(job.employer || ''),
      municipality: sanitizeText(job.municipality || ''),
      url: String(job.url || ''),
      atsHost
    },
    result: {
      status: String(result.status || 'failed'),
      statusLabel: sanitizeText(result.statusLabel || ''),
      errorReason: sanitizeText(result.errorReason || result.error || ''),
      steps: (Array.isArray(result.steps) ? result.steps : []).map((s) => sanitizeText(s)),
      unansweredQuestions: sanitizeArray(result.unansweredQuestions)
    },
    formSnapshot: sanitizeArray(result.formSnapshot),
    screenshotFile: screenshotFileName
  };
}

export class IssueReporter {
  constructor(inboxDir) {
    this.setInboxDir(inboxDir);
  }

  setInboxDir(inboxDir) {
    this.inboxDir = inboxDir;
    this.pendingDir = path.join(inboxDir, 'pending');
    this.resolvedDir = path.join(inboxDir, 'resolved');
  }

  ensureDirs() {
    fs.mkdirSync(this.pendingDir, { recursive: true });
    fs.mkdirSync(this.resolvedDir, { recursive: true });
  }

  saveReport({ appVersion, engineVersion, job, result, screenshotBase64 = '', screenshotPath = '' }) {
    this.ensureDirs();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const slug = slugify(`${job?.employer || ''}-${job?.headline || 'job'}`);
    const reportId = `${stamp}_${slug}`;
    const jsonPath = path.join(this.pendingDir, `${reportId}.json`);
    let screenshotDest = '';
    let screenshotFileName = '';

    if (screenshotBase64) {
      screenshotFileName = `${reportId}.jpg`;
      screenshotDest = path.join(this.pendingDir, screenshotFileName);
      fs.writeFileSync(screenshotDest, Buffer.from(screenshotBase64, 'base64'));
    } else if (screenshotPath && fs.existsSync(screenshotPath)) {
      screenshotFileName = `${reportId}.jpg`;
      screenshotDest = path.join(this.pendingDir, screenshotFileName);
      fs.copyFileSync(screenshotPath, screenshotDest);
    }

    const report = buildSanitizedDiagnosticReport({
      appVersion,
      engineVersion,
      job,
      result,
      screenshotFileName
    });
    report.reportId = reportId;

    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');

    const promptLines = [
      `Fixa detta PlatsSök AI auto-apply-fel:`,
      `Rapport: ${jsonPath}`,
      screenshotDest ? `Skärmdump: ${screenshotDest}` : '',
      `Jobb: ${report.job.headline} (${report.job.employer}) — ${report.result.errorReason}`
    ].filter(Boolean);

    return {
      reportId,
      jsonPath,
      screenshotPath: screenshotDest,
      clipboardPrompt: promptLines.join('\n')
    };
  }

  listPending() {
    if (!fs.existsSync(this.pendingDir)) return [];
    return fs
      .readdirSync(this.pendingDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse()
      .map((f) => path.join(this.pendingDir, f));
  }
}
