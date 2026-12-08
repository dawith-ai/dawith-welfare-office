import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { PatchType, TextRun, patchDocument } from 'docx';
import { PDFDocument, rgb } from 'pdf-lib';

const MAX_TEMPLATE_BYTES = 25 * 1024 * 1024;
const SUPPORTED_EXTENSIONS = new Set(['.docx', '.hwpx']);
const standardFontDataPath = `${path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../node_modules/pdfjs-dist/standard_fonts').replaceAll('\\', '/')}/`;
const labelHints = [
  [/기관|organization/i, '기관명'],
  [/사업명|program|business/i, '사업명'],
  [/기간|period|date/i, '기간'],
  [/대상|인원|participant|target/i, '대상·인원'],
  [/필요|배경|necessity|background/i, '추진 배경·필요성'],
  [/목표|goal|objective/i, '사업 목표'],
  [/활동|내용|activity|content/i, '주요 활동'],
  [/일정|schedule|timeline/i, '추진 일정'],
  [/예산|budget/i, '예산 계획'],
  [/성과|지표|indicator|outcome/i, '성과지표·평가방법'],
  [/회의|meeting/i, '회의명'],
  [/참석|attendee/i, '참석자'],
  [/안건|agenda/i, '주요 안건'],
  [/논의|discussion/i, '논의 내용'],
  [/결정|decision/i, '결정사항'],
  [/후속|action|next/i, '후속 실행 항목'],
];

function extension(fileName) {
  return path.extname(String(fileName || '')).toLowerCase();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeXml(value) {
  return String(value ?? '').replace(/[<>&'\"]/g, (character) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[character]));
}

function humanizeToken(token) {
  const normalized = String(token || '').trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  const hint = labelHints.find(([pattern]) => pattern.test(normalized))?.[1];
  return hint || normalized || '입력 항목';
}

function validateData(data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
  if (!buffer.length || buffer.length > MAX_TEMPLATE_BYTES) throw new Error('template_size_invalid');
  return buffer;
}

async function xmlEntries(data) {
  const zip = await JSZip.loadAsync(validateData(data));
  const entries = [];
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !name.endsWith('.xml')) continue;
    entries.push({ name, text: await entry.async('text') });
  }
  return { zip, entries };
}

function findTokens(xmlText) {
  const tokens = new Set();
  const rawPattern = /\{\{\s*([^{}]+?)\s*\}\}/g;
  const withoutTags = String(xmlText).replace(/<[^>]+>/g, '');
  for (const match of withoutTags.matchAll(rawPattern)) tokens.add(match[1].trim());
  return [...tokens].filter((token) => token.length > 0 && token.length < 120);
}

function hasExactToken(xmlText, token) {
  const escaped = escapeRegExp(token);
  return new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`).test(String(xmlText));
}

function fieldDescriptors(tokens) {
  return tokens.map((token, index) => ({
    key: token,
    token,
    label: humanizeToken(token),
    placeholder: `{{${token}}}`,
    required: true,
    order: index + 1,
  }));
}

export async function analyzeTemplate({ fileName, data } = {}) {
  const format = extension(fileName);
  if (!SUPPORTED_EXTENSIONS.has(format)) throw new Error('template_format_unsupported');
  const buffer = validateData(data);
  const { entries } = await xmlEntries(buffer);
  const tokens = [...new Set(entries.flatMap((entry) => findTokens(entry.text)))];
  const unsupportedTokens = format === '.hwpx' ? tokens.filter((token) => !entries.some((entry) => hasExactToken(entry.text, token))) : [];
  const fields = fieldDescriptors(tokens.filter((token) => !unsupportedTokens.includes(token)));
  return {
    format: format.slice(1),
    fileName: path.basename(String(fileName || '기관 양식')),
    size: buffer.length,
    fields,
    fieldCount: fields.length,
    ready: fields.length > 0 && unsupportedTokens.length === 0,
    warnings: unsupportedTokens.length ? [`${unsupportedTokens.map((token) => `{{${token}}}`).join(', ')} 태그가 XML 텍스트 노드로 분리되어 있습니다. 한 덩어리의 텍스트로 다시 입력하세요.`] : fields.length ? [] : ['양식에서 {{항목명}} 태그를 찾지 못했습니다. 원본 문서에 태그를 넣거나 항목 매핑을 수동으로 설정하세요.'],
    guidance: 'Word 또는 한글 양식의 입력 위치에 {{기관명}}, {{사업명}}, {{회의일시}}처럼 태그를 넣으면 원본 서식과 표를 유지한 채 값을 주입할 수 있습니다.',
  };
}

function textRunChildren(value) {
  const lines = String(value ?? '').split(/\r?\n/);
  return lines.flatMap((line, index) => [new TextRun({ text: line, break: index ? 1 : 0 })]);
}

async function renderDocx(data, fields) {
  const patches = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { type: PatchType.PARAGRAPH, children: textRunChildren(value) }]));
  return patchDocument({
    outputType: 'nodebuffer',
    data: validateData(data),
    patches,
    keepOriginalStyles: true,
  });
}

async function renderHwpx(data, fields) {
  const { zip, entries } = await xmlEntries(data);
  for (const entry of entries) {
    // Body text lives in <hp:t> runs of Contents/sectionN.xml, where a line
    // break is <hp:lineBreak/> (what 한글 itself writes). Elsewhere (metadata)
    // multi-line values collapse to one line.
    const body = /^Contents\/section\d+\.xml$/i.test(entry.name);
    let replaced = entry.text;
    for (const [key, value] of Object.entries(fields)) {
      const lines = String(value ?? '').split(/\r?\n/).map(escapeXml);
      const xml = body ? lines.join('<hp:lineBreak/>') : lines.join(' ');
      if (key.startsWith('\u0000')) {
        replaced = replaced.split(escapeXml(key.slice(1))).join(xml);
      } else {
        const token = escapeRegExp(key);
        replaced = replaced.replace(new RegExp(`\\{\\{\\s*${token}\\s*\\}\\}`, 'g'), () => xml);
      }
    }
    // <hp:linesegarray> caches where 한글 laid out each line for the old text.
    // Left in place, 한글 draws the new text on those stale positions, so lines
    // overlap. It is optional; without it 한글 lays the paragraph out again.
    if (body && replaced !== entry.text) replaced = replaced.replace(/<hp:linesegarray>[\s\S]*?<\/hp:linesegarray>/g, '');
    if (replaced !== entry.text) zip.file(entry.name, replaced);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

let rhwpReady;
let kordocApiPromise;

async function kordocApi() {
  kordocApiPromise ||= import('kordoc');
  return kordocApiPromise;
}

async function readHwpText(data) {
  const module = await import('../public/vendor/rhwp/rhwp.js');
  rhwpReady ||= module.default({ module_or_path: gunzipSync(fs.readFileSync(new URL('../public/vendor/rhwp/rhwp_bg.wasm.gz', import.meta.url))) });
  await rhwpReady;
  const document = new module.HwpDocument(new Uint8Array(data));
  try {
    const raw = document.getTextFileUnicode?.() || document.getTextFileText();
    const parsed = JSON.parse(raw);
    return { text: (typeof parsed === 'string' ? parsed : parsed.text || parsed.value || '').replace(/\r\n/g, '\n').trim(), pages: document.pageCount() };
  } finally {
    document.free();
  }
}

function inferredBlankFields(text, prefix = 'field') {
  const fields = [];
  const pattern = /([^\n:：]{1,36}\s*[:：])\s*([_＿.．·…\-－]{3,})/g;
  for (const match of String(text || '').matchAll(pattern)) {
    const label = match[1].replace(/[:：\s]+$/, '').trim();
    if (!label || fields.some((field) => field.label === label)) continue;
    fields.push({ key: `${prefix}_${fields.length + 1}`, label, type: 'blank', sourceText: match[0], required: false, confidence: 'inferred' });
    if (fields.length >= 60) break;
  }
  return fields;
}

function tagFields(analysis) {
  return analysis.fields.map((field) => ({ ...field, key: field.token, type: 'tag', confidence: 'observed' }));
}

function combineFields(tagged, inferred) {
  const labels = new Set(tagged.map((field) => field.label));
  return [...tagged, ...inferred.filter((field) => !labels.has(field.label))].slice(0, 80).map((field, index) => ({ ...field, order: index + 1 }));
}

function kordocFormFields(schema) {
  return (schema?.fields || []).map((field, index) => ({
    key: `hwp_form_${index + 1}`,
    label: String(field.label || `입력 항목 ${index + 1}`).trim(),
    matchLabel: String(field.label || `입력 항목 ${index + 1}`).trim(),
    row: Number(field.row || 0),
    col: Number(field.col || 0),
    placeholder: `표 ${Number(field.row || 0) + 1}행 ${Number(field.col || 0) + 1}열`,
    type: 'hwp-structured',
    fieldType: field.type || 'text',
    required: Boolean(field.required),
    confidence: Number(schema.confidence || 0),
    order: index + 1,
  }));
}

function normalizeFormLabel(value) {
  return String(value || '').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function expandRepeatedTableFields(blocks, fields) {
  const fieldsByRow = new Map();
  for (const field of fields) {
    if (!Number.isInteger(field.row)) continue;
    if (!fieldsByRow.has(field.row)) fieldsByRow.set(field.row, []);
    fieldsByRow.get(field.row).push(field);
  }

  const repeated = [];
  for (const group of fieldsByRow.values()) {
    if (group.length < 3) continue;
    const matches = [];
    for (const block of blocks || []) {
      const rows = block.type === 'table' ? block.table?.cells : null;
      if (!Array.isArray(rows)) continue;
      for (let headerRow = 0; headerRow + 1 < rows.length; headerRow += 1) {
        if (group.every((field) => normalizeFormLabel(rows[headerRow]?.[field.col]?.text) === normalizeFormLabel(field.matchLabel || field.label))) {
          matches.push({ rows, headerRow });
        }
      }
    }
    if (matches.length !== 1) continue;
    const { rows, headerRow } = matches[0];
    const firstBodyRow = headerRow + 1;
    if (!group.every((field) => field.row === firstBodyRow)) continue;

    const rowSignature = (row) => row.map((cell) => `${Number(cell.colSpan || 1)}:${Number(cell.rowSpan || 1)}`).join(',');
    const signature = rowSignature(rows[firstBodyRow] || []);
    const blankRows = [];
    for (let rowIndex = firstBodyRow; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex];
      if (rowSignature(row) !== signature || row.some((cell) => String(cell.text || '').trim())) break;
      blankRows.push(rowIndex);
    }
    if (blankRows.length < 2) continue;

    for (let rowOffset = 1; rowOffset < blankRows.length; rowOffset += 1) {
      const rowNumber = rowOffset + 1;
      for (const field of group) {
        const baseLabel = field.matchLabel || field.label;
        repeated.push({
          ...field,
          key: `${field.key}_repeat_${rowNumber}`,
          label: `${baseLabel} (${rowNumber}번째 행)`,
          matchLabel: baseLabel,
          placeholder: `표 ${blankRows[rowOffset] + 1}행 ${Number(field.col || 0) + 1}열`,
          row: blankRows[rowOffset],
          order: fields.length + repeated.length + 1,
        });
      }
    }
  }
  return [...fields, ...repeated];
}

function valuesByFormLabel(definitions, valueFor) {
  const values = {};
  for (const [index, definition] of definitions.entries()) {
    const label = definition.matchLabel || definition.label;
    const key = normalizeFormLabel(label);
    if (!key) continue;
    const value = valueFor(definition, index);
    if (Object.hasOwn(values, key)) values[key] = Array.isArray(values[key]) ? [...values[key], value] : [values[key], value];
    else values[key] = value;
  }
  return values;
}

async function makeWritableKordocFields(data, fields) {
  if (!fields.length) return { fields, mapped: 0, unplaced: 0 };
  const markers = new Map(fields.map((field, index) => [field.key, `DAWITH_FIELD_${index + 1}_PLACEHOLDER`]));
  const values = valuesByFormLabel(fields, (field) => markers.get(field.key));
  const { fillForm } = await kordocApi();
  const probe = await fillForm(Buffer.from(data), values, 'hwpx-preserve');
  const targetByMarker = new Map((probe.fill?.filled || []).map((field) => [field.value, field.target]).filter(([marker, target]) => markersHasValue(markers, marker) && target));
  const writable = fields.filter((field) => targetByMarker.has(markers.get(field.key)));
  const byTarget = new Map();
  for (const field of writable) {
    const target = targetByMarker.get(markers.get(field.key));
    const targetKey = `${target.table}:${target.row}:${target.col}`;
    if (!byTarget.has(targetKey)) byTarget.set(targetKey, []);
    byTarget.get(targetKey).push(field);
  }
  const collapsed = [];
  for (const group of byTarget.values()) {
    const first = group[0];
    const target = targetByMarker.get(markers.get(first.key));
    let field = first;
    if (group.length > 1) {
      const detail = group.slice(1).map((field) => field.label.replace(/[()（）:：]/g, '').trim()).filter(Boolean);
      field = { ...first, label: [...new Set([first.label, ...detail])].join(' · ') };
    }
    collapsed.push({ field, target });
  }
  collapsed.sort((a, b) => a.target.table - b.target.table || a.target.row - b.target.row || a.target.col - b.target.col);
  return { fields: collapsed.map(({ field }) => field), mapped: writable.length, unplaced: fields.length - writable.length };
}

function markersHasValue(markers, value) {
  for (const marker of markers.values()) if (marker === value) return true;
  return false;
}

function estimatePdfTextWidth(text, fontSize) {
  const widths = { ' ': 0.278, '!': 0.278, '"': 0.355, '#': 0.556, '$': 0.556, '%': 0.889, '&': 0.667, "'": 0.191, '(': 0.333, ')': 0.333, '*': 0.389, '+': 0.584, ',': 0.278, '-': 0.333, '.': 0.278, '/': 0.278, '0': 0.556, '1': 0.556, '2': 0.556, '3': 0.556, '4': 0.556, '5': 0.556, '6': 0.556, '7': 0.556, '8': 0.556, '9': 0.556, ':': 0.278, ';': 0.278, '<': 0.584, '=': 0.584, '>': 0.584, '?': 0.556, '@': 1.015, A: 0.667, B: 0.667, C: 0.722, D: 0.722, E: 0.667, F: 0.611, G: 0.778, H: 0.722, I: 0.278, J: 0.5, K: 0.667, L: 0.556, M: 0.833, N: 0.722, O: 0.778, P: 0.667, Q: 0.778, R: 0.722, S: 0.667, T: 0.611, U: 0.722, V: 0.667, W: 0.944, X: 0.667, Y: 0.667, Z: 0.611, _: 0.556, a: 0.556, b: 0.556, c: 0.5, d: 0.556, e: 0.556, f: 0.278, g: 0.556, h: 0.556, i: 0.222, j: 0.222, k: 0.5, l: 0.222, m: 0.833, n: 0.556, o: 0.556, p: 0.556, q: 0.556, r: 0.333, s: 0.5, t: 0.278, u: 0.556, v: 0.5, w: 0.722, x: 0.5, y: 0.5, z: 0.5 };
  return [...String(text)].reduce((sum, character) => {
    if (/[가-힣\u3000-\u9fff]/.test(character)) return sum + fontSize;
    return sum + fontSize * (widths[character] ?? 0.5);
  }, 0);
}

let koreanOcrWorkerPromise;
const koreanOcrCachePath = path.join(os.tmpdir(), 'dawith-welfare-office', 'tesseract');

async function getKoreanOcrWorker() {
  if (!koreanOcrWorkerPromise) {
    koreanOcrWorkerPromise = (async () => {
      fs.mkdirSync(koreanOcrCachePath, { recursive: true });
      const [{ createWorker, PSM }, { default: languageData }] = await Promise.all([
        import('tesseract.js'),
        import('@tesseract.js-data/kor'),
      ]);
      const compactLanguagePath = path.join(path.dirname(languageData.langPath), `${path.basename(languageData.langPath)}_best_int`);
      const worker = await createWorker('kor', 1, { langPath: compactLanguagePath, gzip: languageData.gzip, cachePath: koreanOcrCachePath });
      await worker.setParameters({ tessedit_pageseg_mode: String(PSM.SPARSE_TEXT), preserve_interword_spaces: '1' });
      return worker;
    })().catch((error) => {
      koreanOcrWorkerPromise = null;
      throw error;
    });
  }
  return koreanOcrWorkerPromise;
}

function groupPixelLines(counts, threshold, maxGap = 2) {
  const groups = [];
  let start = -1;
  let end = -1;
  for (let index = 0; index < counts.length; index += 1) {
    if (counts[index] >= threshold) {
      if (start < 0) start = index;
      end = index;
    } else if (start >= 0 && index - end > maxGap) {
      groups.push(Math.round((start + end) / 2));
      start = -1;
    }
  }
  if (start >= 0) groups.push(Math.round((start + end) / 2));
  return groups;
}

function scannedPdfHorizontalLines(image) {
  const { width, height, data } = image;
  const rows = new Uint32Array(height);
  for (let y = 0; y < height; y += 1) {
    let run = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      if (data[offset] < 170 && data[offset + 1] < 170 && data[offset + 2] < 170) {
        run += 1;
        rows[y] = Math.max(rows[y], run);
      } else run = 0;
    }
  }
  return groupPixelLines(rows, width * 0.24, 2);
}

function scannedPdfVerticalLines(image, top, bottom) {
  const { width, data } = image;
  const height = bottom - top;
  if (height < 12) return [];
  const columns = new Uint32Array(width);
  for (let x = 0; x < width; x += 1) {
    let run = 0;
    for (let y = top; y < bottom; y += 1) {
      const offset = (y * width + x) * 4;
      if (data[offset] < 170 && data[offset + 1] < 170 && data[offset + 2] < 170) {
        run += 1;
        columns[x] = Math.max(columns[x], run);
      } else run = 0;
    }
  }
  return groupPixelLines(columns, height * 0.78, 1);
}

function inferScannedPdfFields({ ocrPages, pageSizes, imagePages }) {
  const fields = [];
  for (const { pageIndex, lines, words } of ocrPages) {
    const image = imagePages[pageIndex];
    const { width, height, scale } = pageSizes[pageIndex];
    const horizontal = scannedPdfHorizontalLines(image);
    const rows = horizontal.slice(0, -1).map((top, index) => ({ top, bottom: horizontal[index + 1] }))
      .filter(({ top, bottom }) => bottom - top >= 22 && bottom - top <= height * 0.15);
    for (const { top, bottom } of rows) {
      const rowHeight = bottom - top;
      const vertical = scannedPdfVerticalLines(image, top, bottom);
      if (vertical.length < 3) continue;
      const inset = Math.max(3, Math.round(scale * 1.7));
      const cells = vertical.slice(0, -1).map((x0, index) => {
        const x1 = vertical[index + 1];
        const inner = { x0: x0 + inset, x1: x1 - inset, y0: top + inset, y1: bottom - inset };
        const content = words.filter((word) => {
          const centerX = (word.bbox.x0 + word.bbox.x1) / 2;
          const centerY = (word.bbox.y0 + word.bbox.y1) / 2;
          return word.confidence >= 42 && centerX >= inner.x0 && centerX <= inner.x1 && centerY >= inner.y0 && centerY <= inner.y1;
        });
        return { inner, content, width: x1 - x0 };
      });
      for (let cellIndex = 0; cellIndex < cells.length - 1; cellIndex += 1) {
        const labelCell = cells[cellIndex];
        const valueCell = cells[cellIndex + 1];
        const labelText = labelCell.content.map((word) => word.text).join(' ').replace(/[\s:：*·ㆍ]+/g, ' ').trim();
        const valueText = valueCell.content.map((word) => word.text).join('').replace(/\s+/g, '');
        const displayLabel = labelText.replace(/^[*•※#\s]+/, '').replace(/(?<=\p{Script=Hangul})\s+(?=\p{Script=Hangul})/gu, '').replace(/\s+/g, ' ').trim();
        const compactLabel = displayLabel.replace(/[\s()[\]【】「」『』.,，.·ㆍ:：/]/g, '');
        const labelWords = labelText.split(/\s+/).filter(Boolean);
        if (compactLabel.length < 2 || compactLabel.length > 16 || labelText.length > 24 || labelWords.length > 10) continue;
        if (/동의|개인정보|보유기간|수집|이용|제공|목적|사업|서류|증빙|제출|업무|항목|기간|선택정보|필수정보/.test(compactLabel)) continue;
        if (/^(성별남여|구분|내용|비고|연락처받는곳|전화|주소우편|지않음|않음)$/.test(compactLabel)) continue;
        if (/□|동의함|동의하지않음|동의하십니까|제공에동의|SMS/.test(valueText)) continue;
        if (labelCell.width > width * 0.34 || labelCell.width < rowHeight * 0.55) continue;
        if ((valueCell.inner.y1 - valueCell.inner.y0) / scale < 8 || valueCell.width / scale < 30 || valueCell.width < rowHeight * 1.25 || valueCell.width > width * 0.75) continue;
        const valueHasText = valueCell.content.some((word) => !/^[\s.[\]()/·ㆍ_＿0-9남여년월일-]+$/.test(word.text));
        if (valueHasText) continue;
        const { x0, x1, y0, y1 } = valueCell.inner;
        const pageHeight = pageSizes[pageIndex].pdfHeight;
        fields.push({
          key: `pdf_ocr_${fields.length + 1}`,
          label: displayLabel === '전번호' ? '연락처' : displayLabel,
          type: 'pdf-ocr',
          pageIndex,
          x: x0 / scale,
          y: pageHeight - y1 / scale,
          width: (x1 - x0) / scale,
          height: (y1 - y0) / scale,
          fontSize: Math.max(8, Math.min(12, (y1 - y0) / scale * 0.42)),
          required: false,
          confidence: 'inferred',
        });
      }
    }
  }
  return fields;
}

async function analyzeScannedPdf(pdf, pageTexts, { includeTextPages = false, maxPages = 20 } = {}) {
  const { createCanvas } = await import('@napi-rs/canvas');
  const worker = await getKoreanOcrWorker();
  const ocrPages = [];
  const imagePages = [];
  const pageSizes = [];
  const ocrText = Array(pdf.numPages).fill('');
  const scale = 2.4;
  let skippedPages = 0;
  for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex += 1) {
    if (pageTexts[pageIndex]?.trim() && !includeTextPages) continue;
    if (ocrPages.length >= maxPages) { skippedPages += 1; continue; }
    const page = await pdf.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const context = canvas.getContext('2d');
    await page.render({ canvasContext: context, viewport }).promise;
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    let recognizedText = '';
    let lines = [];
    let words = [];
    if (pageTexts[pageIndex]?.trim()) {
      const content = await page.getTextContent();
      words = content.items.filter((item) => String(item.str || '').trim()).map((item) => {
        const x = Number(item.transform?.[4] || 0);
        const y = Number(item.transform?.[5] || 0);
        const itemWidth = Math.max(1, Number(item.width || item.height || 1));
        const itemHeight = Math.max(1, Number(item.height || item.transform?.[3] || 1));
        const rect = viewport.convertToViewportRectangle([x, y - itemHeight * 0.2, x + itemWidth, y + itemHeight * 0.8]);
        return { text: item.str, confidence: 100, bbox: { x0: Math.min(rect[0], rect[2]), y0: Math.min(rect[1], rect[3]), x1: Math.max(rect[0], rect[2]), y1: Math.max(rect[1], rect[3]) } };
      });
      recognizedText = pageTexts[pageIndex];
    } else {
      const { data } = await worker.recognize(canvas.toBuffer('image/png'), {}, { blocks: true });
      for (const block of data.blocks || []) for (const paragraph of block.paragraphs || []) for (const line of paragraph.lines || []) {
        lines.push(line);
        words.push(...line.words);
      }
      recognizedText = data.text || '';
    }
    ocrPages.push({ pageIndex, lines, words });
    imagePages[pageIndex] = image;
    pageSizes[pageIndex] = { scale, width: canvas.width, height: canvas.height, pdfHeight: page.view[3] - page.view[1] };
    ocrText[pageIndex] = recognizedText;
    page.cleanup();
  }
  return { fields: inferScannedPdfFields({ ocrPages, pageSizes, imagePages }), text: ocrText.join('\n'), skippedPages, analyzedPages: ocrPages.length };
}

export async function analyzeImportedTemplate({ fileName, data } = {}) {
  const format = extension(fileName);
  const buffer = validateData(data);
  if (format === '.docx') {
    const analysis = await analyzeTemplate({ fileName, data: buffer });
    return { ...analysis, fields: tagFields(analysis), sourceFormat: 'docx', outputFormat: 'docx', outputData: buffer, extractedText: '' };
  }
  if (format === '.hwp' || format === '.hwpx') {
    const normalizedName = format === '.hwp' ? `${path.basename(fileName, format)}.hwpx` : path.basename(fileName);
    let outputData = buffer;
    let conversionWarnings = [];
    if (format === '.hwp') {
      try {
        const { convertToHwpx } = await kordocApi();
        const converted = await convertToHwpx(buffer, { engine: 'kordoc' });
        outputData = Buffer.from(converted.data);
        conversionWarnings = converted.warnings || [];
      } catch {
        outputData = Buffer.from(await convertHwpToHwpx(buffer));
        conversionWarnings = ['고급 변환 엔진을 사용할 수 없어 기본 HWP 변환기로 열었습니다.'];
      }
    }
    const xmlAnalysis = await analyzeTemplate({ fileName: normalizedName, data: outputData });
    let parsedText = '';
    let parsedPages = 0;
    let structuredFields = [];
    let structuredCandidateCount = 0;
    let structuredMappedCount = 0;
    let unplacedFields = 0;
    let parserWarning = '';
    try {
      const { parse, extractFormSchema } = await kordocApi();
      const parsed = await parse(outputData, { ocr: false });
      if (parsed.success) {
        parsedText = parsed.markdown || '';
        parsedPages = Number(parsed.pageCount || 0);
        const tableCandidates = kordocFormFields(extractFormSchema(parsed.blocks)).filter((field) => field.row >= 0 && field.col >= 0);
        const candidates = expandRepeatedTableFields(parsed.blocks, tableCandidates);
        structuredCandidateCount = candidates.length;
        const writable = await makeWritableKordocFields(outputData, candidates);
        structuredFields = writable.fields;
        structuredMappedCount = writable.mapped;
        unplacedFields = writable.unplaced;
        parserWarning = (parsed.warnings || []).map((warning) => warning.message).filter(Boolean).join(' ');
      } else parserWarning = parsed.message || '고급 문서 분석기가 양식 구조를 읽지 못했습니다.';
    } catch {
      parserWarning = '고급 문서 분석기를 실행하지 못해 기본 입력란 분석으로 전환했습니다.';
    }
    if (!parsedText) {
      try {
        const fallback = await readHwpText(outputData);
        parsedText = fallback.text;
        parsedPages ||= fallback.pages;
      } catch { /* Keep the extracted tag fields. */ }
    }
    const fields = combineFields(tagFields(xmlAnalysis), [...structuredFields, ...inferredBlankFields(parsedText, 'hwp')]);
    const warnings = [...conversionWarnings];
    if (parserWarning) warnings.push(parserWarning);
    if (structuredFields.length) warnings.push('표 구조에서 입력 후보를 찾았습니다. 동의 문구·선택 항목이 포함될 수 있으므로 입력란을 확인한 뒤 사용하세요.');
    if (unplacedFields) warnings.push(`${unplacedFields}개 후보는 원본 표의 쓰기 위치를 안전하게 연결하지 못해 자동 입력 목록에서 뺐습니다.`);
    if (!fields.length) warnings.push('양식에서 표식이나 입력란을 찾지 못했습니다. 원본에 입력 위치를 추가하거나 다른 형식으로 변환해 보세요.');
    const inferredCount = fields.filter((field) => field.confidence === 'inferred').length;
    const coverage = {
      pagesTotal: parsedPages,
      pagesWithLayoutAnalyzed: parsedPages,
      structuredCandidates: structuredCandidateCount,
      structuredWriteTargetsVerified: structuredMappedCount,
      structuredCandidatesNotMapped: unplacedFields,
      inferredCount,
      reviewRequired: inferredCount > 0 || unplacedFields > 0 || warnings.length > 0 || !fields.length,
    };
    return { format: 'hwpx', fileName: normalizedName, size: buffer.length, pages: parsedPages || (format === '.hwp' ? 0 : undefined), fields, fieldCount: fields.length, ready: fields.length > 0, coverage, warnings, guidance: '한글 표·문단 구조와 입력 표식을 분석해 로컬 양식함에 등록합니다.', sourceFormat: format.slice(1), outputFormat: 'hwpx', outputData, extractedText: parsedText };
  }
  if (format === '.pdf') {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    let pdf;
    try { pdf = await pdfjs.getDocument({ data: new Uint8Array(buffer), useWorkerFetch: false, isEvalSupported: false, disableFontFace: true, standardFontDataUrl: standardFontDataPath }).promise; }
    catch (error) {
      if (process.env.NODE_ENV === 'test') console.error('PDF.js template parse failed:', error?.stack || error);
      throw new Error('template_invalid');
    }
    const pageTexts = [];
    const positioned = [];
    const widgetPositions = new Map();
    for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex += 1) {
      const page = await pdf.getPage(pageIndex + 1);
      const content = await page.getTextContent();
      const text = content.items.map((item) => item.str || '').join(' ');
      pageTexts.push(text);
      for (const item of content.items) positioned.push({ pageIndex, item });
      for (const annotation of await page.getAnnotations({ intent: 'display' })) {
        if (annotation.subtype !== 'Widget' || !annotation.fieldName || !Array.isArray(annotation.rect)) continue;
        const [x0, y0, x1, y1] = annotation.rect;
        widgetPositions.set(annotation.fieldName, { pageIndex, x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
      }
    }
    const pdfDocument = await PDFDocument.load(buffer);
    const pdfFields = pdfDocument.getForm().getFields();
    const widgets = pdfFields.filter((field) => field.constructor.name === 'PDFTextField' && widgetPositions.has(field.getName())).map((field, index) => ({ key: field.getName(), label: field.getName().split('.').at(-1), type: 'pdf-widget', widgetType: field.constructor.name, ...widgetPositions.get(field.getName()), required: false, confidence: 'observed', order: index + 1 }));
    const staticFields = [];
    const staticPattern = /([^\n:：]{1,36}\s*[:：])\s*([_＿.．·…\-－]{3,})/g;
    for (const { pageIndex, item } of positioned) {
      const source = String(item.str || '');
      for (const match of source.matchAll(staticPattern)) {
        const label = match[1].replace(/[:：\s]+$/, '').trim();
        if (!label || widgets.some((field) => field.label === label) || staticFields.some((field) => field.label === label)) continue;
        const valueStart = match.index + match[0].indexOf(match[2]);
        const fontSize = Math.max(8, Number(item.transform?.[0] || 10));
        staticFields.push({ key: `pdf_${staticFields.length + 1}`, label, type: 'pdf-static', sourceText: match[0], pageIndex, x: Number(item.transform?.[4] || 0) + estimatePdfTextWidth(source.slice(0, valueStart), fontSize), y: Number(item.transform?.[5] || 0), width: Math.max(30, estimatePdfTextWidth(match[2], fontSize)), fontSize, required: false, confidence: 'inferred' });
      }
    }
    let scannedPdfText = '';
    let scannedPdfError = false;
    let layoutPagesAnalyzed = 0;
    let fields = [...widgets, ...staticFields].slice(0, 80);
    let skippedOcrPages = 0;
    // Native text and AcroForm widgets do not reveal blank cells drawn as
    // vector lines. Inspect page geometry even when other fields were found.
    // Otherwise a PDF with three printed blanks would silently skip every
    // table cell on that page.
    {
      try {
        const scanned = await analyzeScannedPdf(pdf, pageTexts, { includeTextPages: true });
        const existingPositions = new Set(fields.map((field) => `${field.pageIndex}:${Math.round(field.x)}:${Math.round(field.y)}`));
        const uniqueScanned = scanned.fields.filter((field) => !existingPositions.has(`${field.pageIndex}:${Math.round(field.x)}:${Math.round(field.y)}`));
        fields = [...fields, ...uniqueScanned].slice(0, 80);
        skippedOcrPages = scanned.skippedPages;
        layoutPagesAnalyzed = scanned.analyzedPages;
        scannedPdfText = scanned.text;
      } catch (error) {
        scannedPdfError = true;
        if (process.env.NODE_ENV === 'test') console.error('Scanned PDF OCR failed:', error?.stack || error);
      }
    }
    await pdf.destroy();
    fields = fields.map((field, index) => ({ ...field, order: index + 1 }));
    const warnings = [];
    if (pdfFields.length > widgets.length) warnings.push('체크박스·선택 목록이나 위치를 확인할 수 없는 PDF 폼 항목은 자동 작성 대상에서 제외했습니다.');
    if (scannedPdfError) warnings.push('스캔 PDF OCR을 실행하지 못했습니다. PDF가 선명한지 확인한 뒤 다시 분석하세요.');
    if (fields.some((field) => field.type === 'pdf-ocr')) warnings.push('OCR로 표의 빈 입력 칸을 추정했습니다. 작성본은 원본과 대조해 확인하세요.');
    if (skippedOcrPages) warnings.push(`문서가 길어 OCR은 최대 20쪽까지만 분석했습니다. 나머지 ${skippedOcrPages}쪽은 입력 칸 분석에서 제외됐습니다.`);
    const inferredCount = fields.filter((field) => field.confidence === 'inferred').length;
    const coverage = {
      pagesTotal: pdfDocument.getPageCount(),
      pagesWithNativeTextAnalyzed: pageTexts.filter((text) => text.trim()).length,
      pagesWithLayoutAnalyzed: layoutPagesAnalyzed,
      layoutScanTruncated: skippedOcrPages > 0,
      fieldsBySource: Object.fromEntries(['pdf-widget', 'pdf-static', 'pdf-ocr'].map((type) => [type, fields.filter((field) => field.type === type).length])),
      inferredCount,
      reviewRequired: !fields.length || inferredCount > 0 || skippedOcrPages > 0 || scannedPdfError || warnings.length > 0,
    };
    if (!fields.length) warnings.push('PDF에서 입력 필드를 찾지 못했습니다. 직접 입력할 수 있는 PDF 텍스트 필드나 선명한 표 양식인지 확인하세요.');
    return { format: 'pdf', fileName: path.basename(fileName), size: buffer.length, pages: pdfDocument.getPageCount(), fields, fieldCount: fields.length, ready: fields.length > 0, coverage, warnings, guidance: 'PDF 입력 필드·밑줄·스캔 표의 빈 칸을 찾아 로컬 양식함에 등록합니다.', sourceFormat: 'pdf', outputFormat: 'pdf', outputData: buffer, extractedText: [pageTexts.join('\n'), scannedPdfText].filter(Boolean).join('\n') };
  }
  throw new Error('template_format_unsupported');
}

async function convertHwpToHwpx(data) {
  const { default: initialize, HwpDocument } = await import('../public/vendor/rhwp/rhwp.js');
  rhwpReady ||= initialize({ module_or_path: gunzipSync(fs.readFileSync(new URL('../public/vendor/rhwp/rhwp_bg.wasm.gz', import.meta.url))) });
  await rhwpReady;
  const document = new HwpDocument(new Uint8Array(data));
  try { return document.exportHwpx(); }
  finally { document.free(); }
}

export async function renderImportedTemplate({ fileName, data, fields = {}, definitions = [], textImages = {} } = {}) {
  const format = extension(fileName);
  if (format === '.docx') return renderDocx(validateData(data), fields);
  if (format === '.pdf') {
    const document = await PDFDocument.load(validateData(data));
    const form = document.getForm();
    for (const definition of definitions) {
      const value = String(fields[definition.key] ?? '');
      if (!value) continue;
      if (!['pdf-widget', 'pdf-static', 'pdf-ocr'].includes(definition.type) || !textImages[definition.key] || !Number.isFinite(definition.pageIndex)) continue;
      const page = document.getPages()[definition.pageIndex];
      if (!page) continue;
      const width = Math.max(20, Number(definition.width || 0));
      const height = Math.max(10, Number(definition.height || definition.fontSize * 1.4 || 14));
      const x = Number(definition.x || 0);
      const y = Number(definition.y || 0) - (definition.type === 'pdf-static' ? height * 0.62 : 0);
      const widget = definition.type === 'pdf-widget';
      page.drawRectangle({ x, y, width, height, color: rgb(1, 1, 1), ...(widget ? { borderColor: rgb(0.45, 0.45, 0.45), borderWidth: 0.65 } : {}) });
      const image = await document.embedPng(Buffer.from(String(textImages[definition.key]), 'base64'));
      page.drawImage(image, { x: x + 1, y: y + 1, width: Math.max(1, width - 2), height: Math.max(1, height - 2) });
      if (definition.type === 'pdf-widget') {
        try {
          const field = form.getField(definition.key);
          field.enableReadOnly();
          for (const annotation of field.acroField.getWidgets()) annotation.setFlagTo(2, true);
        } catch { /* Keep the source page if a widget cannot be hidden safely. */ }
      }
    }
    return document.save();
  }
  const replacements = {};
  for (const definition of definitions) {
    const value = String(fields[definition.key] ?? '');
    if (!value) continue;
    if (definition.type === 'tag') replacements[definition.token || definition.key] = value;
    if (definition.type === 'blank' && definition.sourceText) replacements[`\u0000${definition.sourceText}`] = `${definition.label}: ${value}`;
  }
  const normalizedName = format === '.hwp' ? `${path.basename(fileName, format)}.hwpx` : fileName;
  const normalizedData = format === '.hwp' ? Buffer.from(await convertHwpToHwpx(validateData(data))) : validateData(data);
  let output = await renderHwpx(normalizedData, replacements);
  const formDefinitions = definitions.filter((definition) => definition.type === 'hwp-structured');
  if (formDefinitions.length) {
    const valuesByLabel = {};
    for (const definition of formDefinitions) {
      const value = String(fields[definition.key] ?? '');
      if (!value) continue;
      const label = definition.matchLabel || definition.label;
      const key = normalizeFormLabel(label);
      if (Object.hasOwn(valuesByLabel, key)) {
        valuesByLabel[key] = Array.isArray(valuesByLabel[key]) ? [...valuesByLabel[key], value] : [valuesByLabel[key], value];
      } else valuesByLabel[key] = value;
    }
    if (Object.keys(valuesByLabel).length) {
      const { fillForm } = await kordocApi();
      const result = await fillForm(Buffer.from(output), valuesByLabel, 'hwpx-preserve');
      if (result.fill?.unmatched?.length) throw new Error('template_fill_incomplete');
      output = Buffer.from(result.output);
    }
  }
  return output;
}

export async function renderTemplate({ fileName, data, fields = {} } = {}) {
  const format = extension(fileName);
  if (format === '.docx') return renderDocx(data, fields);
  if (format === '.hwpx') return renderHwpx(data, fields);
  throw new Error('template_format_unsupported');
}

export function uploadedTemplateId(id) {
  return `uploaded:${String(id || '').replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

export function isUploadedTemplateId(id) {
  return String(id || '').startsWith('uploaded:');
}

export { MAX_TEMPLATE_BYTES, SUPPORTED_EXTENSIONS };
