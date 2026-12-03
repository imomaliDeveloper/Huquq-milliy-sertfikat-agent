const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { createCanvas } = require('@napi-rs/canvas');
const sharp = require('sharp');
const { PDF_PATH, IMAGES_DIR, ROOT_DIR } = require('../src/config');
const {
  initDb,
  upsertTestsBatch,
  upsertOpenQuestionsBatch,
  resetTests,
  resetOpenQuestions,
  closeDb,
} = require('../src/db');

const RENDER_SCALE = 2.5;
const PAD_X = 24;
const PAD_Y = 20;
const CASE_GAP = 28;
const DIVIDER_X_PT = 297.64;

/**
 * Load pdfjs-dist ESM module from CommonJS cleanly.
 */
async function loadPdfJs() {
  const pdfjsPath = path.join(ROOT_DIR, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs');
  return import(pathToFileURL(pdfjsPath).href);
}

/**
 * Extract normalized text items with top-down coordinates from a PDF page.
 */
async function getPageTextItems(page) {
  const vp = page.getViewport({ scale: 1.0 });
  const tc = await page.getTextContent();
  return tc.items
    .filter((i) => i.str && i.str.trim())
    .map((i) => ({
      str: i.str.trim(),
      x: i.transform[4],
      y: vp.height - i.transform[5],
      w: i.width,
      h: i.height,
    }));
}

/**
 * Parse answer keys for all 20 variants (pages 135-138).
 */
async function parseAnswerKeys(doc) {
  const keys = {};
  for (let p = 135; p <= Math.min(138, doc.numPages); p++) {
    const page = await doc.getPage(p);
    const items = await getPageTextItems(page);
    const headers = items
      .filter((i) => /\(T-\d{2}\)/.test(i.str))
      .sort((a, b) => a.y - b.y);

    for (let hIdx = 0; hIdx < headers.length; hIdx++) {
      const h = headers[hIdx];
      const match = h.str.match(/\((T-\d{2})\)/);
      if (!match) continue;
      const variant = match[1];
      const yMin = h.y;
      const yMax = hIdx + 1 < headers.length ? headers[hIdx + 1].y : 815;

      const block = items.filter((i) => i.y > yMin + 2 && i.y < yMax - 2);
      const numItems = block.filter((i) => {
        if (!/^\d{1,2}$/.test(i.str)) return false;
        const n = parseInt(i.str, 10);
        return n >= 1 && n <= 35;
      });
      const ansItems = block.filter((i) => /^[ABCD]$/.test(i.str));

      if (!keys[variant]) keys[variant] = {};
      for (const ni of numItems) {
        const qNum = parseInt(ni.str, 10);
        const cx = ni.x + ni.w / 2;
        let best = null;
        let bestDist = Infinity;

        for (const ai of ansItems) {
          const dy = ai.y - ni.y;
          const dx = Math.abs(ai.x + ai.w / 2 - cx);
          if (dy > 4 && dy < 20 && dx < 12) {
            const dist = dx + dy * 0.1;
            if (dist < bestDist) {
              bestDist = dist;
              best = ai.str;
            }
          }
        }
        if (best) {
          keys[variant][qNum] = best;
        }
      }
    }
  }
  return keys;
}

/**
 * Group single-column text items into reading-order lines.
 */
function groupColumnLines(colItems) {
  const sorted = [...colItems].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const item of sorted) {
    let line = lines.find((l) => Math.abs(l.y - item.y) < 2.5);
    if (!line) {
      line = { y: item.y, items: [] };
      lines.push(line);
    }
    line.items.push(item);
  }
  return lines.map((l) => {
    l.items.sort((a, b) => a.x - b.x);
    return l.items
      .map((i) => i.str)
      .join(' ')
      .replace(/\s+([.,:;?!)])/g, '$1');
  });
}

/**
 * Parse legal explanations for all 20 variants (pages 139-160).
 */
async function parseExplanations(doc) {
  const allLines = [];
  for (let p = 139; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const items = await getPageTextItems(page);
    const body = items.filter(
      (i) => i.y < 810 && !i.str.startsWith("III BO'LIM")
    );
    const left = body.filter((i) => i.x < 295);
    const right = body.filter((i) => i.x >= 295);
    allLines.push(...groupColumnLines(left), ...groupColumnLines(right));
  }

  const explanations = {};
  let curVariant = null;
  let curQ = null;
  let buf = [];

  function flushQuestion() {
    if (!curVariant || !curQ || curQ > 45) return;
    const text = buf.join(' ').replace(/\s+/g, ' ').trim();
    const m = text.match(/^\d+-savol\.\s*Javob:\s*(.+?)\.\s*Asos:\s*(.+)$/);
    if (m) {
      if (!explanations[curVariant]) explanations[curVariant] = {};
      explanations[curVariant][curQ] = {
        answer: m[1].trim(),
        explanation: m[2].trim(),
      };
    }
  }

  for (const line of allLines) {
    const vm = line.match(/^\d+-VARIANT\s*\((T-\d{2})\)/i);
    if (vm) {
      flushQuestion();
      curVariant = vm[1];
      curQ = null;
      buf = [];
      continue;
    }
    const qm = line.match(/^(\d{1,2})-savol\./);
    if (qm) {
      flushQuestion();
      curQ = parseInt(qm[1], 10);
      buf = [line];
      continue;
    }
    if (curQ !== null) {
      buf.push(line);
    }
  }
  flushQuestion();

  return explanations;
}

/**
 * Detect continuous vertical column divider line segments near x = 297.64pt.
 */
function findCenterDividerRuns(rgba, width, height) {
  const cx = Math.round(DIVIDER_X_PT * RENDER_SCALE);
  const xMin = Math.max(0, cx - 4);
  const xMax = Math.min(width - 1, cx + 4);
  const yStartScan = Math.round(40 * RENDER_SCALE);
  const yEndScan = Math.min(height, Math.round(810 * RENDER_SCALE));
  const isRowDark = new Uint8Array(height);

  for (let y = yStartScan; y < yEndScan; y++) {
    for (let x = xMin; x <= xMax; x++) {
      const idx = (y * width + x) * 4;
      if (rgba[idx + 3] > 10 && (rgba[idx] < 235 || rgba[idx + 1] < 235 || rgba[idx + 2] < 235)) {
        isRowDark[y] = 1;
        break;
      }
    }
  }

  const minRunPx = Math.round(25 * RENDER_SCALE);
  const runs = [];
  let start = -1;
  for (let y = 0; y < height; y++) {
    if (isRowDark[y]) {
      if (start === -1) start = y;
    } else {
      if (start !== -1 && y - start >= minRunPx) {
        runs.push([start / RENDER_SCALE, (y - 1) / RENDER_SCALE]);
      }
      start = -1;
    }
  }
  if (start !== -1 && height - start >= minRunPx) {
    runs.push([start / RENDER_SCALE, (height - 1) / RENDER_SCALE]);
  }
  return runs;
}

/**
 * Find the tight pixel bounding box of non-white content inside a PDF-pt rectangle.
 * Returns pixel coordinates { left, top, width, height } on the rendered canvas.
 */
function getTightPixelRect(rgba, canvasWidth, canvasHeight, ptRect) {
  const x0 = Math.max(0, Math.floor(ptRect.x0 * RENDER_SCALE));
  const y0 = Math.max(0, Math.floor(ptRect.y0 * RENDER_SCALE));
  const x1 = Math.min(canvasWidth - 1, Math.ceil(ptRect.x1 * RENDER_SCALE));
  const y1 = Math.min(canvasHeight - 1, Math.ceil(ptRect.y1 * RENDER_SCALE));

  let minX = x1;
  let minY = y1;
  let maxX = x0;
  let maxY = y0;
  let found = false;

  for (let y = y0; y <= y1; y++) {
    const rowOffset = y * canvasWidth;
    for (let x = x0; x <= x1; x++) {
      const idx = (rowOffset + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      if (r < 246 || g < 246 || b < 246) {
        found = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (!found) {
    return {
      left: x0,
      top: y0,
      width: Math.max(1, x1 - x0 + 1),
      height: Math.max(1, y1 - y0 + 1),
    };
  }

  return {
    left: minX,
    top: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}

/**
 * Extract a cropped RGBA buffer from the page buffer using a tight pixel rect.
 */
async function extractCropPngBuffer(pagePngBuffer, rect) {
  return sharp(pagePngBuffer)
    .extract(rect)
    .png()
    .toBuffer();
}

/**
 * Save a single question image with clean uniform white padding.
 */
async function savePaddedQuestionImage(pagePngBuffer, qRect, outPath) {
  const cropBuf = await extractCropPngBuffer(pagePngBuffer, qRect);
  await sharp({
    create: {
      width: qRect.width + PAD_X * 2,
      height: qRect.height + PAD_Y * 2,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  })
    .composite([{ input: cropBuf, left: PAD_X, top: PAD_Y }])
    .png({ compressionLevel: 9, palette: true })
    .toFile(outPath);
}

/**
 * Save a composite image combining the shared case text above question 33/34/35.
 */
async function saveCaseQuestionImage(pagePngBuffer, caseRect, qRect, outPath) {
  const caseBuf = await extractCropPngBuffer(pagePngBuffer, caseRect);
  const qBuf = await extractCropPngBuffer(pagePngBuffer, qRect);

  const contentWidth = Math.max(caseRect.width, qRect.width);
  const totalWidth = contentWidth + PAD_X * 2;
  const totalHeight = PAD_Y + caseRect.height + CASE_GAP + qRect.height + PAD_Y;

  const dividerY = PAD_Y + caseRect.height + Math.floor(CASE_GAP / 2);
  const dividerSvg = Buffer.from(
    `<svg width="${contentWidth}" height="2" xmlns="http://www.w3.org/2000/svg">
       <rect x="0" y="0" width="${contentWidth}" height="2" fill="#CBD5E1"/>
     </svg>`
  );

  await sharp({
    create: {
      width: totalWidth,
      height: totalHeight,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  })
    .composite([
      { input: caseBuf, left: PAD_X, top: PAD_Y },
      { input: dividerSvg, left: PAD_X, top: dividerY },
      { input: qBuf, left: PAD_X, top: PAD_Y + caseRect.height + CASE_GAP },
    ])
    .png({ compressionLevel: 9, palette: true })
    .toFile(outPath);
}

async function main() {
  const shouldReset = process.argv.includes('--reset');

  if (!fs.existsSync(PDF_PATH)) {
    throw new Error(`PDF fayl topilmadi: ${PDF_PATH}`);
  }

  console.log('PDF yuklanmoqda...');
  const pdfjsLib = await loadPdfJs();
  const data = new Uint8Array(fs.readFileSync(PDF_PATH));
  const standardFontDataUrl =
    pathToFileURL(path.join(ROOT_DIR, 'node_modules', 'pdfjs-dist', 'standard_fonts')).href + '/';

  const doc = await pdfjsLib.getDocument({
    data,
    standardFontDataUrl,
    verbosity: 0,
  }).promise;

  console.log(`Jami sahifalar: ${doc.numPages}`);

  console.log('1/3. Javoblar kaliti va huquqiy asoslar parse qilinmoqda...');
  const answerKeys = await parseAnswerKeys(doc);
  const explanations = await parseExplanations(doc);

  let validatedClosed = 0;
  let validatedOpen = 0;
  for (let vIdx = 1; vIdx <= 20; vIdx++) {
    const variant = `T-${String(vIdx).padStart(2, '0')}`;
    for (let q = 1; q <= 35; q++) {
      const keyAns = answerKeys[variant]?.[q];
      const exp = explanations[variant]?.[q];
      if (!keyAns || !exp) {
        throw new Error(`Ma'lumot yetishmayapti: ${variant} ${q}-savol`);
      }
      if (keyAns !== exp.answer) {
        throw new Error(`Javoblar mos emas (${variant} ${q}-savol): kalit=${keyAns}, izoh=${exp.answer}`);
      }
      validatedClosed++;
    }
    for (let q = 36; q <= 45; q++) {
      const exp = explanations[variant]?.[q];
      if (!exp || !exp.answer || !exp.explanation) {
        throw new Error(`Ochiq savol ma'lumoti yetishmayapti: ${variant} ${q}-savol`);
      }
      validatedOpen++;
    }
  }
  console.log(`Tasdiqlandi: ${validatedClosed} ta yopiq test va ${validatedOpen} ta ochiq savol 100% mos.`);

  if (!fs.existsSync(IMAGES_DIR)) {
    fs.mkdirSync(IMAGES_DIR, { recursive: true });
  }

  console.log('2/3. Test va ochiq savollar rasmlarga qirqilmoqda (pages 4-134)...');
  const parsedClosedRecords = [];
  const parsedOpenRecords = [];

  for (let p = 4; p <= 134; p++) {
    const page = await doc.getPage(p);
    const items = await getPageTextItems(page);
    const tHeader = items.find((i) => /^T-\d{2}$/.test(i.str));
    if (!tHeader) continue;
    const variant = tHeader.str;

    const body = items.filter(
      (i) => i.y >= 40 && i.y <= 810 && !(i.str === 'HUQUQSHUNOSLIK FANLARI' && i.y < 60)
    );

    const qStarts = body
      .filter(
        (i) =>
          /^\d{1,2}\.$/.test(i.str) &&
          (Math.abs(i.x - 34) < 5 || Math.abs(i.x - 305.6) < 5) &&
          i.h >= 9.0
      )
      .map((i) => ({ ...i, num: parseInt(i.str, 10) }));

    const hasTargetQuestion = qStarts.some((q) => q.num >= 1 && q.num <= 45);
    if (!hasTargetQuestion) continue;

    // Render page once at high resolution
    const vp = page.getViewport({ scale: RENDER_SCALE });
    const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const pagePngBuffer = canvas.toBuffer('image/png');
    const dividerRuns = findCenterDividerRuns(rgba, canvas.width, canvas.height);

    const hasDividerAt = (yStart, yEnd) =>
      dividerRuns.some(([r0, r1]) => Math.min(r1, yEnd) - Math.max(r0, yStart) >= 15);

    const leftQs = qStarts.filter((q) => q.x < 100).sort((a, b) => a.y - b.y);
    const rightQs = qStarts.filter((q) => q.x >= 200).sort((a, b) => a.y - b.y);
    const caseIntro = body.find((i) => /(33[-–]35)/.test(i.str));

    const leftBands = leftQs.map((lq, idx) => {
      const y0 = lq.y - lq.h - 3;
      let y1 = idx + 1 < leftQs.length ? leftQs[idx + 1].y - leftQs[idx + 1].h - 3 : 805;
      if (caseIntro && caseIntro.y > lq.y && caseIntro.y - 10 < y1) {
        y1 = caseIntro.y - 10;
      }
      const twoCol = hasDividerAt(lq.y, Math.min(y1, lq.y + 45));
      return {
        ...lq,
        y0,
        y1,
        x0: 24,
        x1: twoCol ? 293 : 572,
        isFullWidth: !twoCol,
      };
    });

    const rightBands = rightQs.map((rq, idx) => {
      const y0 = rq.y - rq.h - 3;
      let y1 = idx + 1 < rightQs.length ? rightQs[idx + 1].y - rightQs[idx + 1].h - 3 : 805;
      if (caseIntro && caseIntro.y > rq.y && caseIntro.y - 10 < y1) {
        y1 = caseIntro.y - 10;
      }
      for (const lb of leftBands) {
        if (lb.y0 > rq.y && lb.isFullWidth && lb.y0 - 2 < y1) {
          y1 = lb.y0 - 2;
        }
      }
      return { ...rq, y0, y1, x0: 301, x1: 572 };
    });

    let caseRect = null;
    if (caseIntro) {
      const q33 = qStarts.find((q) => q.num === 33);
      const q35 = qStarts.find((q) => q.num === 35);
      const caseY0 = caseIntro.y - caseIntro.h - 4;
      const caseY1 = Math.min(
        q33 ? q33.y - q33.h - 3 : 805,
        q35 ? q35.y - q35.h - 3 : 805
      );
      caseRect = getTightPixelRect(rgba, canvas.width, canvas.height, {
        x0: 24,
        y0: caseY0,
        x1: 572,
        y1: caseY1,
      });
    }

    const variantDir = path.join(IMAGES_DIR, variant);
    if (!fs.existsSync(variantDir)) {
      fs.mkdirSync(variantDir, { recursive: true });
    }

    const pageQuestions = [...leftBands, ...rightBands]
      .filter((q) => q.num >= 1 && q.num <= 45)
      .sort((a, b) => a.num - b.num);

    for (const q of pageQuestions) {
      const qRect = getTightPixelRect(rgba, canvas.width, canvas.height, {
        x0: q.x0,
        y0: q.y0,
        x1: q.x1,
        y1: q.y1,
      });

      const fileName = `q${String(q.num).padStart(2, '0')}.png`;
      const absOutPath = path.join(variantDir, fileName);
      const relOutPath = path.posix.join('images', variant, fileName);

      if (q.num >= 33 && q.num <= 35 && caseRect) {
        await saveCaseQuestionImage(pagePngBuffer, caseRect, qRect, absOutPath);
      } else {
        await savePaddedQuestionImage(pagePngBuffer, qRect, absOutPath);
      }

      if (q.num <= 35) {
        parsedClosedRecords.push({
          variant,
          question_number: q.num,
          image_path: relOutPath,
          correct_answer: answerKeys[variant][q.num],
          explanation: explanations[variant][q.num].explanation,
        });
      } else {
        parsedOpenRecords.push({
          variant,
          question_number: q.num,
          image_path: relOutPath,
          answer_text: explanations[variant][q.num].answer,
          explanation: explanations[variant][q.num].explanation,
        });
      }
    }

    if (p % 10 === 0 || p === 134) {
      console.log(
        `  Sahifa ${p}/134 qayta ishlandi (yopiq: ${parsedClosedRecords.length}, ochiq: ${parsedOpenRecords.length})`
      );
    }
  }

  console.log(
    `3/3. SQLite/Turso bazasiga saqlanmoqda (${parsedClosedRecords.length} ta yopiq test, ${parsedOpenRecords.length} ta ochiq savol)...`
  );
  await initDb();
  if (shouldReset) {
    await resetTests();
    await resetOpenQuestions();
    console.log('  Mavjud testlar va ochiq savollar bazadan tozalandi (--reset).');
  }

  await upsertTestsBatch(parsedClosedRecords);
  await upsertOpenQuestionsBatch(parsedOpenRecords);

  console.log(
    `Muvaffaqiyatli yakunlandi! ${parsedClosedRecords.length} ta yopiq test va ${parsedOpenRecords.length} ta ochiq savol bazaga yozildi.`
  );
}

main()
  .catch((err) => {
    console.error('PDF parse qilishda xatolik:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
