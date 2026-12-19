// Proper A4 Multi-Page PDF Generator with WinAnsiEncoding (full Swedish å, ä, ö, Å, Ä, Ö support)
// and accurate word-wrapping so paragraphs never clip off the right margin.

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

export function createFormattedPdfBuffer(text, options = {}) {
  const fontSize = options.fontSize || 10.5;
  const lineHeight = options.lineHeight || 15;
  const marginX = options.marginX || 54;
  const marginTop = options.marginTop || 58;
  const marginBottom = options.marginBottom || 54;
  const pageWidth = 595;
  const pageHeight = 842;
  const maxCharsPerLine = options.maxCharsPerLine || 80;

  const lines = wrapTextToLines(text, maxCharsPerLine);
  const usableHeight = pageHeight - marginTop - marginBottom;
  const linesPerPage = Math.max(10, Math.floor(usableHeight / lineHeight));

  const pages = [];
  for (let i = 0; i < lines.length; i += linesPerPage) {
    pages.push(lines.slice(i, i + linesPerPage));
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
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n');

  pages.forEach((pageLines, pageIdx) => {
    const pageId = 5 + pageIdx * 2;
    const contentId = 6 + pageIdx * 2;
    const startY = pageHeight - marginTop;

    let stream = `BT\n${marginX} ${startY} Td\n${lineHeight} TL\n`;
    pageLines.forEach((line, lineIdx) => {
      const isHeading =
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
