// RFC 5322 / MIME Multipart .eml Draft Generator (zero SMTP passwords needed)
// Includes X-Unsent: 1 so Windows Mail, Outlook, and Thunderbird open it directly in Compose Draft mode
// with To, Subject, UTF-8 Swedish cover letter, and CV PDF already attached.

import fs from 'node:fs';

function encodeMimeHeaderUtf8(str) {
  const s = String(str || '').replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7E]*$/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function wrapBase64(b64, lineLen = 76) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const lines = [];
  for (let i = 0; i < clean.length; i += lineLen) {
    lines.push(clean.slice(i, i + lineLen));
  }
  return lines.join('\r\n');
}

function sanitizeFileName(name) {
  return String(name || 'CV.pdf')
    .replace(/["\\\r\n]/g, '')
    .trim() || 'CV.pdf';
}

export function createApplicationEmlBuffer({
  to = '',
  subject = 'Jobbansökan',
  body = '',
  bodyText = '',
  attachmentName = 'CV.pdf',
  attachmentBuffer = null,
  attachmentPath = ''
} = {}) {
  const boundary = `----=_PlatsSok_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const cleanTo = String(to || '').replace(/[\r\n]+/g, '').trim();
  const safeFile = sanitizeFileName(attachmentName);
  const encodedFileHeader = encodeMimeHeaderUtf8(safeFile);
  const finalBody = body || bodyText || '';
  const finalAttachment =
    attachmentBuffer && attachmentBuffer.length > 0
      ? attachmentBuffer
      : attachmentPath && fs.existsSync(attachmentPath)
        ? fs.readFileSync(attachmentPath)
        : null;

  const headers = [
    `To: ${cleanTo}`,
    `Subject: ${encodeMimeHeaderUtf8(subject)}`,
    'X-Unsent: 1',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ''
  ];

  const bodyB64 = wrapBase64(Buffer.from(String(finalBody).replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64'));
  const parts = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    bodyB64,
    ''
  ];

  if (finalAttachment && finalAttachment.length > 0) {
    const attB64 = wrapBase64(Buffer.from(finalAttachment).toString('base64'));
    parts.push(
      `--${boundary}`,
      `Content-Type: application/pdf; name="${encodedFileHeader}"`,
      `Content-Disposition: attachment; filename="${encodedFileHeader}"`,
      'Content-Transfer-Encoding: base64',
      '',
      attB64,
      ''
    );
  }

  parts.push(`--${boundary}--`, '');

  return Buffer.from([...headers, ...parts].join('\r\n'), 'utf8');
}

export function buildGmailComposeUrl({ to = '', subject = '', body = '' } = {}) {
  const params = new URLSearchParams({
    view: 'cm',
    fs: '1',
    to: String(to || '').trim(),
    su: String(subject || '').trim(),
    body: String(body || '').slice(0, 1800)
  });
  return `https://mail.google.com/mail/?${params.toString()}`;
}
