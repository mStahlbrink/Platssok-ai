// Proper A4 Multi-Page PDF Generator with WinAnsiEncoding (full Swedish å, ä, ö, Å, Ä, Ö support),
// modern optional cover-letter header styling, accurate word-wrapping, and lightweight fallback PDF text extraction.

import zlib from 'node:zlib';

const WIN_ANSI_EXTRAS = {
  0x20AC: 0x80, // €
  0x201A: 0x82, // ‚
  0x201E: 0x84, // „
  0x2026: 0x85, // …
  0x2018: 0x91, // ‘
  0x2019: 0x92, // ’
  0x201C: 0x93, // “
  0x201D: 0x94, // ”
  0x2022: 0x95, // •
  0x2013: 0x96, // –
  0x2014: 0x97  // —
};

function encodePdfWinAnsiString(line) {
  let out = '';
  for (const ch of String(line || '')) {
    const code = ch.charCodeAt(0);
    if (ch === '\\' || ch === '(' || ch === ')') {
      out += '\\' + ch;
    } else if (code >= 0x20 && code <= 0x7E) {
      out += ch;
    } else if (code >= 0xA0 && code <= 0xFF) {
      // Latin-1 Supplement (includes å=0xE5, ä=0xE4, ö=0xF6, Å=0xC5, Ä=0xC4, Ö=0xD6, é=0xE9)
      out += '\\' + code.toString(8).padStart(3, '0');
    } else if (WIN_ANSI_EXTRAS[code] !== undefined) {
      out += '\\' + WIN_ANSI_EXTRAS[code].toString(8).padStart(3, '0');
    } else if (code === 0x09) {
      out += '    ';
    } else {
      out += ' ';
    }
  }
  return out;
}

export function wrapTextToLines(text, maxCharsPerLine = 82) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawParagraphs = normalized.split('\n');
  const wrapped = [];

  for (const paragraph of rawParagraphs) {
    const trimmedRight = paragraph.replace(/\s+$/, '');
    if (!trimmedRight) {
      wrapped.push('');
      continue;
    }

    const indentMatch = trimmedRight.match(/^(\s*[-•*]\s+|\s+)/);
    const continuationIndent = indentMatch ? ' '.repeat(Math.min(indentMatch[1].length, 4)) : '';
    const words = trimmedRight.split(/\s+/);
    let current = '';

    for (const word of words) {
      if (!current) {
        if (word.length <= maxCharsPerLine) {
          current = word;
        } else {
          // Hard-split exceptionally long tokens (e.g., long URLs)
          for (let i = 0; i < word.length; i += maxCharsPerLine) {
            const chunk = word.slice(i, i + maxCharsPerLine);
            if (i + maxCharsPerLine < word.length) wrapped.push(chunk);
            else current = chunk;
          }
        }
      } else if (current.length + 1 + word.length <= maxCharsPerLine) {
        current += ' ' + word;
      } else {
        wrapped.push(current);
        current = continuationIndent + word;
      }
    }
    if (current) wrapped.push(current);
  }

  return wrapped;
}

/**
 * Generate a clean A4 PDF buffer.
 * Pass `options.header = { applicantName, contactLine, date, subject }` for a modern styled cover letter layout.
 */
export function createFormattedPdfBuffer(text, options = {}) {
  const fontSize = options.fontSize || 10.5;
  const lineHeight = options.lineHeight || 15.5;
  const marginX = options.marginX || 56;
  const marginTop = options.marginTop || 58;
  const marginBottom = options.marginBottom || 54;
  const pageWidth = 595;
  const pageHeight = 842;
  const maxCharsPerLine = options.maxCharsPerLine || 78;

  const header = options.header && typeof options.header === 'object' ? options.header : null;
  const headerName = String(header?.applicantName || '').trim();
  const headerContact = String(header?.contactLine || '').trim();
  const headerDate = String(header?.date || '').trim();
  const headerSubject = String(header?.subject || '').trim();
  const hasStyledHeader = Boolean(header && (headerName || headerSubject || headerContact));

  const lines = wrapTextToLines(text, maxCharsPerLine);
  const firstPageHeaderHeight = hasStyledHeader
    ? 44 + (headerContact ? 16 : 0) + (headerDate ? 16 : 0) + (headerSubject ? 28 : 8)
    : 0;

  const usableFirstPage = pageHeight - marginTop - marginBottom - firstPageHeaderHeight;
  const usableNextPage = pageHeight - marginTop - marginBottom;
  const firstPageCap = Math.max(8, Math.floor(usableFirstPage / lineHeight));
  const nextPageCap = Math.max(10, Math.floor(usableNextPage / lineHeight));

  const pages = [];
  if (lines.length <= firstPageCap) {
    pages.push(lines.length ? lines : ['']);
  } else {
    pages.push(lines.slice(0, firstPageCap));
    for (let i = firstPageCap; i < lines.length; i += nextPageCap) {
      pages.push(lines.slice(i, i + nextPageCap));
    }
  }
  if (!pages.length) pages.push(['']);

  // PDF Object layout:
  // 1: Catalog
  // 2: Pages
  // 3: Font (Helvetica with WinAnsiEncoding)
  // 4: Font Bold (Helvetica-Bold with WinAnsiEncoding)
  // For each page idx p:
  //   pageObjId = 5 + p * 2
  //   contentObjId = 6 + p * 2
  const objects = [];
  const pageObjIds = pages.map((_, idx) => 5 + idx * 2);

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`
  );
  objects.push(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n'
  );
  objects.push(
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n'
  );

  const totalPages = pages.length;

  pages.forEach((pageLines, pageIdx) => {
    const pageId = 5 + pageIdx * 2;
    const contentId = 6 + pageIdx * 2;
    let cursorY = pageHeight - marginTop;
    let stream = '';

    if (hasStyledHeader && pageIdx === 0) {
      // Subtle modern top accent bar
      const barY = pageHeight - 36;
      const barWidth = pageWidth - marginX * 2;
      stream += `q\n0.23 0.36 0.80 rg\n${marginX} ${barY} ${barWidth} 3 re f\nQ\n`;
      cursorY = barY - 22;

      if (headerName) {
        stream += `BT\n0.08 0.11 0.19 rg\n/F2 15.5 Tf\n${marginX} ${cursorY} Td\n(${encodePdfWinAnsiString(headerName)}) Tj\nET\n`;
        cursorY -= 17;
      }

      if (headerContact) {
        stream += `BT\n0.38 0.44 0.53 rg\n/F1 9.2 Tf\n${marginX} ${cursorY} Td\n(${encodePdfWinAnsiString(headerContact)}) Tj\nET\n`;
        cursorY -= 15;
      }

      // Clean divider rule
      const ruleY = cursorY + 4;
      stream += `q\n0.84 0.87 0.92 RG\n0.75 w\n${marginX} ${ruleY} m ${pageWidth - marginX} ${ruleY} l S\nQ\n`;
      cursorY -= 16;

      if (headerDate) {
        stream += `BT\n0.42 0.47 0.56 rg\n/F1 9 Tf\n${marginX} ${cursorY} Td\n(${encodePdfWinAnsiString(headerDate)}) Tj\nET\n`;
        cursorY -= 16;
      }

      if (headerSubject) {
        const subjectLines = wrapTextToLines(headerSubject, 68).slice(0, 2);
        for (const sLine of subjectLines) {
          stream += `BT\n0.11 0.15 0.24 rg\n/F2 11 Tf\n${marginX} ${cursorY} Td\n(${encodePdfWinAnsiString(sLine)}) Tj\nET\n`;
          cursorY -= 15;
        }
        cursorY -= 8;
      }
    }

    stream += `BT\n0.12 0.15 0.22 rg\n${marginX} ${cursorY} Td\n${lineHeight} TL\n`;
    pageLines.forEach((line, lineIdx) => {
      const isHeading =
        !hasStyledHeader &&
        line.length >= 3 &&
        line.length <= 48 &&
        line === line.toUpperCase() &&
        /[A-ZÅÄÖ]/.test(line) &&
        !line.includes('@') &&
        !line.startsWith('http');

      if (isHeading && pageIdx === 0 && lineIdx === 0) {
        stream += `/F2 14 Tf\n`;
      } else if (isHeading) {
        stream += `/F2 11 Tf\n`;
      } else {
        stream += `/F1 ${fontSize} Tf\n`;
      }

      const encoded = encodePdfWinAnsiString(line);
      if (lineIdx === 0) {
        stream += `(${encoded}) Tj\n`;
      } else {
        stream += `T*\n(${encoded}) Tj\n`;
      }
    });
    stream += 'ET\n';

    if (totalPages > 1) {
      const footerLabel = `Sida ${pageIdx + 1} av ${totalPages}`;
      const footerX = Math.round(pageWidth / 2 - footerLabel.length * 2.2);
      stream += `BT\n0.50 0.55 0.63 rg\n/F1 8.5 Tf\n${footerX} 28 Td\n(${encodePdfWinAnsiString(footerLabel)}) Tj\nET\n`;
    }

    const streamByteLen = Buffer.byteLength(stream, 'latin1');
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentId} 0 obj\n<< /Length ${streamByteLen} >>\nstream\n${stream}endstream\nendobj\n`
    );
  });

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let byteOffset = chunks[0].length;
  const offsets = [0];

  for (const obj of objects) {
    offsets.push(byteOffset);
    const buf = Buffer.from(obj, 'latin1');
    chunks.push(buf);
    byteOffset += buf.length;
  }

  const xrefStart = byteOffset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));

  return Buffer.concat(chunks);
}

export function createFormattedPdfBase64(text, options = {}) {
  return createFormattedPdfBuffer(text, options).toString('base64');
}

function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] || '';
        out += String.fromCharCode(parseInt(oct, 8));
        i += oct.length;
      } else if (next === 'n') {
        out += '\n';
        i++;
      } else if (next === 'r') {
        out += '\r';
        i++;
      } else if (next === 't') {
        out += ' ';
        i++;
      } else {
        out += next;
        i++;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Lightweight zero-dependency fallback PDF text extractor for simple/FlateDecode PDFs
 * (used only when Gemini API key is not configured).
 */
export function extractTextFromPdfBufferFallback(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer)) return '';
  const latin = buffer.toString('latin1');
  const streams = [];
  const streamRx = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = streamRx.exec(latin)) !== null) {
    const rawBytes = Buffer.from(m[1], 'latin1');
    let decoded = '';
    try {
      decoded = zlib.inflateSync(rawBytes).toString('latin1');
    } catch {
      decoded = m[1];
    }
    if (decoded.includes('Tj') || decoded.includes('TJ')) {
      streams.push(decoded);
    }
  }
  if (!streams.length) streams.push(latin);

  const lines = [];
  for (const s of streams) {
    const parts = [];
    const tokenRx = /\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:[\s\S]*?))\]\s*TJ|T\*/g;
    let tok;
    let currentLine = '';
    while ((tok = tokenRx.exec(s)) !== null) {
      if (tok[0] === 'T*') {
        if (currentLine.trim()) parts.push(currentLine.trim());
        currentLine = '';
      } else if (tok[1] !== undefined) {
        currentLine += decodePdfLiteralString(tok[1]);
      } else if (tok[2] !== undefined) {
        const innerRx = /\(((?:\\.|[^\\()])*)\)/g;
        let inner;
        while ((inner = innerRx.exec(tok[2])) !== null) {
          currentLine += decodePdfLiteralString(inner[1]);
        }
      }
    }
    if (currentLine.trim()) parts.push(currentLine.trim());
    if (parts.length) lines.push(parts.join('\n'));
  }

  return lines
    .join('\n\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
