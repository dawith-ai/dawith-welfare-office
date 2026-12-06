import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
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
async function readHwpText(data) {
  const module = await import('../public/vendor/rhwp/rhwp.js');
  rhwpReady ||= module.default({ module_or_path: fs.readFileSync(new URL('../public/vendor/rhwp/rhwp_bg.wasm', import.meta.url)) });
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

function estimatePdfTextWidth(text, fontSize) {
  const widths = { ' ': 0.278, '!': 0.278, '"': 0.355, '#': 0.556, '$': 0.556, '%': 0.889, '&': 0.667, "'": 0.191, '(': 0.333, ')': 0.333, '*': 0.389, '+': 0.584, ',': 0.278, '-': 0.333, '.': 0.278, '/': 0.278, '0': 0.556, '1': 0.556, '2': 0.556, '3': 0.556, '4': 0.556, '5': 0.556, '6': 0.556, '7': 0.556, '8': 0.556, '9': 0.556, ':': 0.278, ';': 0.278, '<': 0.584, '=': 0.584, '>': 0.584, '?': 0.556, '@': 1.015, A: 0.667, B: 0.667, C: 0.722, D: 0.722, E: 0.667, F: 0.611, G: 0.778, H: 0.722, I: 0.278, J: 0.5, K: 0.667, L: 0.556, M: 0.833, N: 0.722, O: 0.778, P: 0.667, Q: 0.778, R: 0.722, S: 0.667, T: 0.611, U: 0.722, V: 0.667, W: 0.944, X: 0.667, Y: 0.667, Z: 0.611, _: 0.556, a: 0.556, b: 0.556, c: 0.5, d: 0.556, e: 0.556, f: 0.278, g: 0.556, h: 0.556, i: 0.222, j: 0.222, k: 0.5, l: 0.222, m: 0.833, n: 0.556, o: 0.556, p: 0.556, q: 0.556, r: 0.333, s: 0.5, t: 0.278, u: 0.556, v: 0.5, w: 0.722, x: 0.5, y: 0.5, z: 0.5 };
  return [...String(text)].reduce((sum, character) => {
    if (/[가-힣\u3000-\u9fff]/.test(character)) return sum + fontSize;
    return sum + fontSize * (widths[character] ?? 0.5);
  }, 0);
}

export async function analyzeImportedTemplate({ fileName, data } = {}) {
  const format = extension(fileName);
  const buffer = validateData(data);
  if (format === '.docx') {
    const analysis = await analyzeTemplate({ fileName, data: buffer });
    return { ...analysis, fields: tagFields(analysis), sourceFormat: 'docx', outputFormat: 'docx', outputData: buffer, extractedText: '' };
  }
  if (format === '.hwp' || format === '.hwpx') {
    const { text, pages } = await readHwpText(buffer);
    const normalizedName = format === '.hwp' ? `${path.basename(fileName, format)}.hwpx` : path.basename(fileName);
    const outputData = format === '.hwp' ? Buffer.from(await convertHwpToHwpx(buffer)) : buffer;
    const xmlAnalysis = await analyzeTemplate({ fileName: normalizedName, data: outputData });
    const fields = combineFields(tagFields(xmlAnalysis), inferredBlankFields(text, 'hwp'));
    return { format: 'hwpx', fileName: normalizedName, size: buffer.length, pages, fields, fieldCount: fields.length, ready: fields.length > 0, warnings: fields.length ? [] : ['양식에서 표식이나 입력란을 찾지 못했습니다. 파일은 저장할 수 있고, 사용 전 입력 위치를 확인해야 합니다.'], guidance: '한글 양식에서 표식 또는 밑줄 입력란을 찾아 로컬 양식함에 등록합니다.', sourceFormat: format.slice(1), outputFormat: 'hwpx', outputData, extractedText: text };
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
    await pdf.destroy();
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
    const fields = [...widgets, ...staticFields].slice(0, 80).map((field, index) => ({ ...field, order: index + 1 }));
    const warnings = [];
    if (pdfFields.length > widgets.length) warnings.push('체크박스·선택 목록이나 위치를 확인할 수 없는 PDF 폼 항목은 자동 작성 대상에서 제외했습니다.');
    if (!fields.length) warnings.push('PDF에서 입력 필드를 자동으로 찾지 못했습니다. 스캔본은 OCR이 필요합니다.');
    return { format: 'pdf', fileName: path.basename(fileName), size: buffer.length, pages: pdfDocument.getPageCount(), fields, fieldCount: fields.length, ready: fields.length > 0, warnings, guidance: 'PDF 텍스트 입력 필드와 밑줄 입력란을 찾아 로컬 양식함에 등록합니다.', sourceFormat: 'pdf', outputFormat: 'pdf', outputData: buffer, extractedText: pageTexts.join('\n') };
  }
  throw new Error('template_format_unsupported');
}

async function convertHwpToHwpx(data) {
  const { default: initialize, HwpDocument } = await import('../public/vendor/rhwp/rhwp.js');
  rhwpReady ||= initialize({ module_or_path: fs.readFileSync(new URL('../public/vendor/rhwp/rhwp_bg.wasm', import.meta.url)) });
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
      if (!['pdf-widget', 'pdf-static'].includes(definition.type) || !textImages[definition.key] || !Number.isFinite(definition.pageIndex)) continue;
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
  return renderHwpx(normalizedData, replacements);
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
