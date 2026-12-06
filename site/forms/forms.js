const MAX_BYTES = 25 * 1024 * 1024;
const DB_NAME = 'dawith-form-library';
const STORE_NAME = 'templates';
const HWP_ENGINE = './vendor/rhwp/rhwp.js';
const PDF_WORKER = './vendor/pdf.worker.min.mjs';
const TESSERACT_ROOT = './vendor/tesseract/';
const PROFILE_KEY = 'dawith-tools-profile-v1';
const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => window.escapeHtml(value);
const fileInput = $('#fileInput');
const dropZone = $('#dropZone');
const fileTitle = $('#fileTitle');
const fileDetail = $('#fileDetail');
const institutionInput = $('#institutionInput');
const analyzeButton = $('#analyzeButton');
const statusBox = $('#analysisStatus');
const libraryList = $('#libraryList');
const analysisPanel = $('#analysisPanel');
const fillPanel = $('#fillPanel');
const welcomePanel = $('#welcomePanel');
let selectedFile = null;
let analysis = null;
let savedItems = [];
let dbPromise;
let koreanOcrWorkerPromise;

async function getKoreanOcrWorker() {
  if (!koreanOcrWorkerPromise) {
    koreanOcrWorkerPromise = (async () => {
      const tesseract = await import(`${TESSERACT_ROOT}tesseract.esm.min.js`);
      const { createWorker, PSM } = tesseract.default || tesseract;
      const worker = await createWorker('kor', 1, {
        workerPath: new URL(`${TESSERACT_ROOT}worker.min.js`, import.meta.url).href,
        corePath: new URL(`${TESSERACT_ROOT}tesseract-core-simd-lstm.wasm.js`, import.meta.url).href,
        langPath: new URL(`${TESSERACT_ROOT}lang/`, import.meta.url).href,
        gzip: true,
        workerBlobURL: false,
      });
      await worker.setParameters({ tessedit_pageseg_mode: String(PSM.SPARSE_TEXT), preserve_interword_spaces: '1' });
      return worker;
    })().catch((error) => {
      koreanOcrWorkerPromise = null;
      throw error;
    });
  }
  return koreanOcrWorkerPromise;
}

function database() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('브라우저 저장소를 열지 못했습니다.'));
  });
  return dbPromise;
}

async function storeRequest(mode, operation) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const request = operation(transaction.objectStore(STORE_NAME));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('브라우저 저장소 요청에 실패했습니다.'));
    transaction.onabort = () => reject(transaction.error || new Error('브라우저 저장소에 저장하지 못했습니다.'));
  });
}

const allTemplates = () => storeRequest('readonly', (store) => store.getAll());
const putTemplate = (template) => storeRequest('readwrite', (store) => store.put(template));
const deleteTemplate = (id) => storeRequest('readwrite', (store) => store.delete(id));

async function putTemplates(templates) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    for (const template of templates) transaction.objectStore(STORE_NAME).put(template);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('양식 백업을 저장하지 못했습니다.'));
    transaction.onabort = () => reject(transaction.error || new Error('양식 백업 저장이 중단되었습니다.'));
  });
}

function showStatus(message, isError = false) {
  statusBox.hidden = !message;
  statusBox.classList.toggle('error', isError);
  statusBox.textContent = message;
}

function showActionError(error) {
  const message = error.name === 'QuotaExceededError'
    ? '브라우저 저장 공간이 부족합니다. 양식을 백업한 뒤 불필요한 항목을 삭제하세요.'
    : error.message || '요청한 작업을 완료하지 못했습니다.';
  showStatus(message, true);
}

function restoreActionButton(button, originalLabel) {
  if (!button) return;
  button.innerHTML = originalLabel;
  button.disabled = false;
}

function runAction(action, button, busyLabel = '') {
  const originalLabel = button?.innerHTML;
  if (button) {
    button.disabled = true;
    if (busyLabel) button.textContent = busyLabel;
  }
  return action().catch(showActionError).finally(() => restoreActionButton(button, originalLabel));
}

function formatSize(size) {
  return size < 1024 * 1024 ? `${Math.ceil(size / 1024)}KB` : `${(size / 1024 / 1024).toFixed(1)}MB`;
}

function safeFileName(value) {
  return String(value || '양식').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 150);
}

function fileExtension(name) {
  return String(name).split('.').pop().toLowerCase();
}

function base64FromBytes(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function escapeXml(value) {
  return String(value ?? '').replace(/[<>&'"]/g, (character) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[character]);
}

function inferBlanks(text, prefix) {
  const fields = [];
  const pattern = /([^\n:：]{1,36}\s*[:：])\s*([_＿.．·…\-－]{3,})/g;
  for (const match of String(text || '').matchAll(pattern)) {
    const label = match[1].replace(/[:：\s]+$/, '').trim();
    if (!label || fields.some((field) => field.label === label)) continue;
    fields.push({ key: `${prefix}_${fields.length + 1}`, label, type: 'blank', sourceText: match[0], confidence: 'inferred', required: false, order: fields.length + 1 });
    if (fields.length >= 60) break;
  }
  return fields;
}

function directChildrenByName(node, localName) {
  return [...node.children].filter((child) => child.localName === localName);
}

function inferTableBlanks(document) {
  const fields = [];
  const tables = [...document.getElementsByTagNameNS('*', 'tbl')];
  const blankPattern = /^[_＿.．·…\-－\s]{3,}$/;
  tables.forEach((table, tableIndex) => {
    const rows = directChildrenByName(table, 'tr');
    const cellTexts = rows.map((row) => directChildrenByName(row, 'tc').map((cell) => [...cell.getElementsByTagNameNS('*', 't')].map((node) => node.textContent || '').join('').trim()));
    rows.forEach((row, rowIndex) => {
      const cells = directChildrenByName(row, 'tc');
      cells.forEach((cell, cellIndex) => {
        const sourceText = [...cell.getElementsByTagNameNS('*', 't')].map((node) => node.textContent || '').join('').trim();
        const labelCell = cells[cellIndex - 1];
        const label = labelCell ? [...labelCell.getElementsByTagNameNS('*', 't')].map((node) => node.textContent || '').join('').trim() : '';
        if ((blankPattern.test(sourceText) || !sourceText) && label && !blankPattern.test(label)) {
          fields.push({ key: `table_${tableIndex + 1}_${rowIndex + 1}_${cellIndex + 1}`, label, type: 'table-blank', sourceText, tableIndex, rowIndex, cellIndex, confidence: 'inferred', required: false, order: fields.length + 1 });
        }
      });
    });
    for (let headerIndex = 0; headerIndex + 2 < rows.length; headerIndex += 1) {
      const headers = cellTexts[headerIndex];
      if (headers.length < 3 || headers.filter((text) => text && !blankPattern.test(text)).length < 3) continue;
      const bodyRows = [];
      for (let rowIndex = headerIndex + 1; rowIndex < rows.length; rowIndex += 1) {
        const cells = cellTexts[rowIndex];
        if (cells.length !== headers.length || cells.some((text) => text && !blankPattern.test(text))) break;
        bodyRows.push(rowIndex);
      }
      if (bodyRows.length < 2) continue;
      for (let rowOffset = 0; rowOffset < bodyRows.length; rowOffset += 1) {
        for (let cellIndex = 0; cellIndex < headers.length; cellIndex += 1) {
          const label = headers[cellIndex];
          if (!label || blankPattern.test(label)) continue;
          const rowIndex = bodyRows[rowOffset];
          const key = `table_${tableIndex + 1}_${rowIndex + 1}_${cellIndex + 1}`;
          if (fields.some((field) => field.key === key)) continue;
          const rowNumber = rowOffset + 1;
          fields.push({ key, label: `${label} (${rowNumber}번째 행)`, matchLabel: label, type: 'table-blank', sourceText: '', tableIndex, rowIndex, cellIndex, confidence: 'inferred', required: false, order: fields.length + 1 });
        }
      }
    }
  });
  return fields;
}

function humanize(token) {
  const name = token.trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  const hints = [[/기관|organization/i, '기관명'], [/사업명|program|business/i, '사업명'], [/기간|period|date/i, '기간'], [/대상|인원|participant|target/i, '대상·인원'], [/필요|배경|necessity|background/i, '추진 배경·필요성'], [/목표|goal|objective/i, '사업 목표'], [/활동|내용|activity|content/i, '주요 활동'], [/일정|schedule|timeline/i, '추진 일정'], [/예산|budget/i, '예산 계획'], [/성과|지표|indicator|outcome/i, '성과지표·평가방법'], [/회의|meeting/i, '회의명'], [/참석|attendee/i, '참석자'], [/안건|agenda/i, '주요 안건'], [/논의|discussion/i, '논의 내용'], [/결정|decision/i, '결정사항'], [/후속|action|next/i, '후속 실행 항목']];
  return hints.find(([pattern]) => pattern.test(name))?.[1] || name || '입력 항목';
}

async function loadHwpxText(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const sections = Object.entries(zip.files).filter(([name, entry]) => !entry.dir && /^Contents\/section\d+\.xml$/i.test(name));
  const texts = [];
  const tags = new Set();
  const tableFields = [];
  for (const [name, entry] of sections) {
    const xml = await entry.async('text');
    const document = new DOMParser().parseFromString(xml, 'application/xml');
    if (document.querySelector('parsererror')) throw new Error('한글 양식의 XML 구조를 읽지 못했습니다.');
    for (const node of document.getElementsByTagNameNS('*', 't')) texts.push(node.textContent || '');
    tableFields.push(...inferTableBlanks(document));
    const flattened = xml.replace(/<[^>]+>/g, '');
    for (const found of flattened.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) tags.add(found[1].trim());
  }
  return { text: texts.join('\n'), tags: [...tags], tableFields, sectionNames: sections.map(([name]) => name) };
}

let rhwpModule;
async function loadHwp(bytes) {
  rhwpModule ||= import(HWP_ENGINE);
  const { default: initialize, HwpDocument } = await rhwpModule;
  const wasm = await fetch(new URL('./vendor/rhwp/rhwp_bg.wasm', import.meta.url)).then((response) => {
    if (!response.ok) throw new Error('한글 파일 엔진을 불러오지 못했습니다.');
    return response.arrayBuffer();
  });
  await initialize({ module_or_path: wasm });
  const document = new HwpDocument(bytes);
  try {
    const parsed = JSON.parse(document.getTextFileUnicode?.() || document.getTextFileText());
    return { text: (typeof parsed === 'string' ? parsed : parsed.text || parsed.value || '').replace(/\r\n/g, '\n').trim(), pages: document.pageCount(), hwpx: document.exportHwpx() };
  } finally { document.free(); }
}

async function analyzeHwpxFile(file, bytes) {
  let payload = bytes;
  let sourceFormat = fileExtension(file.name);
  let pages;
  let text;
  if (sourceFormat === 'hwp') {
    const converted = await loadHwp(bytes);
    payload = converted.hwpx;
    pages = converted.pages;
  }
  const hwpx = await loadHwpxText(payload);
  text = hwpx.text;
  const tokenFields = hwpx.tags.map((token, index) => ({ key: token, token, label: humanize(token), type: 'tag', confidence: 'observed', required: true, order: index + 1 }));
  const blanks = [...inferBlanks(text, 'hwp'), ...hwpx.tableFields];
  const labels = new Set(tokenFields.map((field) => field.label));
  const fields = [...tokenFields, ...blanks.filter((field) => {
    if (!field.label || labels.has(field.label)) return false;
    labels.add(field.label);
    return true;
  })].slice(0, 80).map((field, index) => ({ ...field, order: index + 1 }));
  const warnings = [];
  if (fields.some((field) => field.confidence === 'inferred')) warnings.push('표·밑줄 모양으로 입력 위치를 추정했습니다. 작성본을 원본과 대조하세요.');
  if (!fields.length) warnings.push('양식에서 {{항목명}} 태그나 “항목: ______” 형태의 입력란을 찾지 못했습니다. 양식 원본을 확인한 뒤 등록하세요.');
  const coverage = { pagesTotal: pages || null, sectionsAnalyzed: hwpx.sectionNames.length, tableCandidates: fields.filter((field) => field.type === 'table-blank').length, inferredCount: fields.filter((field) => field.confidence === 'inferred').length, reviewRequired: warnings.length > 0 };
  return { format: 'hwpx', fileName: sourceFormat === 'hwp' ? safeFileName(file.name.replace(/\.hwp$/i, '.hwpx')) : safeFileName(file.name), sourceFormat, outputFormat: 'hwpx', data: payload, fields, pages, coverage, extractedText: text, warnings, ready: fields.length > 0 };
}

async function loadPdfStructure(bytes) {
  const pdfjs = await import('./vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = PDF_WORKER;
  let pdf;
  try { pdf = await pdfjs.getDocument({ data: bytes.slice(), useWorkerFetch: false, isEvalSupported: false }).promise; }
  catch { throw new Error('PDF를 열지 못했습니다. 손상되었거나 암호가 걸린 파일인지 확인하세요.'); }
  const pageTexts = [];
  const textItems = [];
  const widgetsByName = new Map();
  const layoutFields = [];
  let pagesWithLayoutAnalyzed = 0;
  let layoutPagesSkipped = 0;
  let scannedPageCount = 0;
  let scannedPagesWithoutOcr = 0;
  for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex += 1) {
    const page = await pdf.getPage(pageIndex + 1);
    const content = await page.getTextContent();
    const pageText = content.items.map((item) => item.str || '').join(' ');
    pageTexts.push(pageText);
    for (const item of content.items) textItems.push({ pageIndex, item });
    for (const annotation of await page.getAnnotations({ intent: 'display' })) {
      if (annotation.subtype === 'Widget' && annotation.fieldName && Array.isArray(annotation.rect)) {
        const [x0, y0, x1, y1] = annotation.rect;
        widgetsByName.set(annotation.fieldName, { pageIndex, x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
      }
    }
    if (pagesWithLayoutAnalyzed >= 20) {
      layoutPagesSkipped += 1;
      if (!pageText.trim()) { scannedPageCount += 1; scannedPagesWithoutOcr += 1; }
      continue;
    }
    const scale = 2.4;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (context) {
      await page.render({ canvasContext: context, viewport }).promise;
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      let ocrWords = [];
      if (!pageText.trim()) {
        scannedPageCount += 1;
        try {
          const worker = await getKoreanOcrWorker();
          const { data } = await worker.recognize(canvas, {}, { blocks: true });
          for (const block of data.blocks || []) for (const paragraph of block.paragraphs || []) for (const line of paragraph.lines || []) ocrWords.push(...line.words);
        } catch (error) {
          scannedPagesWithoutOcr += 1;
          console.warn('Local Korean PDF OCR failed:', error?.message || error);
        }
      }
      layoutFields.push(...inferPdfLayoutFields(image, content.items, viewport, pageIndex, page.view[3] - page.view[1], scale, ocrWords));
      pagesWithLayoutAnalyzed += 1;
    }
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
  }
  const pageCount = pdf.numPages;
  await pdf.destroy();
  return { pageTexts, textItems, widgetsByName, layoutFields, pagesWithLayoutAnalyzed, layoutPagesSkipped, scannedPageCount, scannedPagesWithoutOcr, pageCount };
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

function inferPdfLayoutFields(image, items, viewport, pageIndex, pageHeight, scale, ocrWords = []) {
  const { width, height, data } = image;
  const rows = new Uint32Array(height);
  for (let y = 0; y < height; y += 1) {
    let run = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      if (data[offset] < 170 && data[offset + 1] < 170 && data[offset + 2] < 170) { run += 1; rows[y] = Math.max(rows[y], run); }
      else run = 0;
    }
  }
  const horizontal = groupPixelLines(rows, width * .24, 2);
  const tableRows = horizontal.slice(0, -1).map((top, index) => ({ top, bottom: horizontal[index + 1] })).filter(({ top, bottom }) => bottom - top >= 22 && bottom - top <= height * .22);
  const words = items.filter((item) => String(item.str || '').trim()).map((item) => {
    const x = Number(item.transform?.[4] || 0);
    const y = Number(item.transform?.[5] || 0);
    const itemWidth = Math.max(1, Number(item.width || item.height || 1));
    const itemHeight = Math.max(1, Number(item.height || item.transform?.[3] || 1));
    const rect = viewport.convertToViewportRectangle([x, y - itemHeight * .2, x + itemWidth, y + itemHeight * .8]);
    return { text: item.str, bbox: { x0: Math.min(rect[0], rect[2]), y0: Math.min(rect[1], rect[3]), x1: Math.max(rect[0], rect[2]), y1: Math.max(rect[1], rect[3]) } };
  });
  words.push(...ocrWords.filter((word) => Number(word.confidence || 0) >= 42 && word.bbox).map((word) => ({ text: word.text, bbox: word.bbox })));
  const fields = [];
  for (const { top, bottom } of tableRows) {
    const rowHeight = bottom - top;
    const columns = new Uint32Array(width);
    for (let x = 0; x < width; x += 1) {
      let run = 0;
      for (let y = top; y < bottom; y += 1) {
        const offset = (y * width + x) * 4;
        if (data[offset] < 170 && data[offset + 1] < 170 && data[offset + 2] < 170) { run += 1; columns[x] = Math.max(columns[x], run); }
        else run = 0;
      }
    }
    const vertical = groupPixelLines(columns, (bottom - top) * .78, 1);
    if (vertical.length < 3) continue;
    const inset = Math.max(3, Math.round(scale * 1.7));
    const cells = vertical.slice(0, -1).map((x0, index) => {
      const x1 = vertical[index + 1];
      const inner = { x0: x0 + inset, x1: x1 - inset, y0: top + inset, y1: bottom - inset };
      const content = words.filter((word) => {
        const centerX = (word.bbox.x0 + word.bbox.x1) / 2;
        const centerY = (word.bbox.y0 + word.bbox.y1) / 2;
        return centerX >= inner.x0 && centerX <= inner.x1 && centerY >= inner.y0 && centerY <= inner.y1;
      });
      return { inner, content, width: x1 - x0 };
    });
    for (let cellIndex = 0; cellIndex < cells.length - 1; cellIndex += 1) {
      const labelCell = cells[cellIndex];
      const valueCell = cells[cellIndex + 1];
      const labelText = labelCell.content.map((word) => word.text).join(' ').replace(/[\s:：*·ㆍ]+/g, ' ').trim();
      const valueText = valueCell.content.map((word) => word.text).join('').replace(/\s+/g, '');
      const label = labelText.replace(/^[*•※#\s]+/, '').replace(/(?<=\p{Script=Hangul})\s+(?=\p{Script=Hangul})/gu, '').replace(/\s+/g, ' ').trim();
      const compact = label.replace(/[\s()[\]【】「」『』.,，·ㆍ:：/]/g, '');
      const valueHasText = valueCell.content.some((word) => !/^[\s.[\]()/·ㆍ_＿0-9남여년월일-]+$/.test(word.text));
      if (compact.length < 2 || compact.length > 16 || labelText.length > 24 || /동의|개인정보|보유기간|수집|이용|제공|목적|사업|서류|증빙|제출|업무|항목|기간/.test(compact)) continue;
      if (/^(성별남여|구분|내용|비고|전화|주소우편|않음)$/.test(compact) || /□|동의함|동의하지않음|동의하십니까/.test(valueText)) continue;
      if (labelCell.width > width * .34 || labelCell.width < rowHeight * .55 || (valueCell.inner.y1 - valueCell.inner.y0) / scale < 8 || valueCell.width / scale < 30 || valueCell.width < rowHeight * 1.25 || valueCell.width > width * .75 || valueHasText) continue;
      const { x0, x1, y0, y1 } = valueCell.inner;
      fields.push({ key: `pdf_layout_${fields.length + 1}`, label, type: 'pdf-layout', pageIndex, x: x0 / scale, y: pageHeight - y1 / scale, width: (x1 - x0) / scale, height: (y1 - y0) / scale, fontSize: Math.max(8, Math.min(12, (y1 - y0) / scale * .42)), confidence: 'inferred', required: false });
    }
  }
  return fields;
}

function makePdfWidgetFields(pdfFields, widgetsByName) {
  return pdfFields.filter((field) => field instanceof PDFLib.PDFTextField && widgetsByName.has(field.getName())).map((field, index) => ({ key: field.getName(), label: field.getName().split('.').at(-1), type: 'pdf-widget', ...widgetsByName.get(field.getName()), confidence: 'observed', required: false, order: index + 1 }));
}

function measurePdfText(value, fontSize) {
  return [...value].reduce((sum, char) => sum + fontSize * (/[가-힣\u3000-\u9fff]/.test(char) ? 1 : /[il.,' ]/.test(char) ? .28 : .56), 0);
}

function makePdfStaticFields(textItems, existingFields) {
  const staticPattern = /([^\n:：]{1,36}\s*[:：])\s*([_＿.．·…\-－]{3,})/g;
  const fields = [];
  for (const { pageIndex, item } of textItems) {
    const source = String(item.str || '');
    for (const match of source.matchAll(staticPattern)) {
      const label = match[1].replace(/[:：\s]+$/, '').trim();
      if (!label || existingFields.some((field) => field.label === label) || fields.some((field) => field.label === label)) continue;
      const valueStart = match.index + match[0].indexOf(match[2]);
      const fontSize = Math.max(8, Number(item.transform?.[0] || 10));
      fields.push({ key: `pdf_${existingFields.length + fields.length + 1}`, label, type: 'pdf-static', sourceText: match[0], pageIndex, x: Number(item.transform?.[4] || 0) + measurePdfText(source.slice(0, valueStart), fontSize), y: Number(item.transform?.[5] || 0), width: Math.max(30, measurePdfText(match[2], fontSize)), fontSize, confidence: 'inferred', required: false, order: fields.length + 1 });
    }
  }
  return fields;
}

async function analyzePdfFile(file, bytes) {
  const { pageTexts, textItems, widgetsByName, layoutFields, pagesWithLayoutAnalyzed, layoutPagesSkipped, scannedPageCount, scannedPagesWithoutOcr, pageCount } = await loadPdfStructure(bytes);
  const pdfDocument = await PDFLib.PDFDocument.load(bytes);
  const pdfFields = pdfDocument.getForm().getFields();
  const widgetFields = makePdfWidgetFields(pdfFields, widgetsByName);
  const foundFields = [...widgetFields, ...makePdfStaticFields(textItems, widgetFields)];
  const existingPositions = new Set(foundFields.map((field) => `${field.pageIndex}:${Math.round(field.x)}:${Math.round(field.y)}`));
  const formFields = [...foundFields, ...layoutFields.filter((field) => !existingPositions.has(`${field.pageIndex}:${Math.round(field.x)}:${Math.round(field.y)}`))].slice(0, 80).map((field, index) => ({ ...field, order: index + 1 }));
  const warnings = [];
  if (pdfFields.length > widgetFields.length) warnings.push('체크박스·선택 목록은 자동 작성에서 제외됩니다. 체크 상태는 원본 파일에서 확인하세요.');
  if (scannedPageCount) warnings.push(scannedPagesWithoutOcr
    ? `${scannedPagesWithoutOcr}쪽은 한글 OCR을 마치지 못했습니다. 네트워크·브라우저 자원을 확인하고 원본을 직접 대조하세요.`
    : `스캔 ${scannedPageCount}쪽을 이 브라우저 안에서 한글 OCR로 분석했습니다. 인식 결과와 입력 위치를 원본과 대조하세요.`);
  if (layoutPagesSkipped) warnings.push(`${layoutPagesSkipped}쪽은 표 선 분석 범위(최대 20쪽)를 넘어 확인되지 않았습니다.`);
  if (formFields.some((field) => field.type === 'pdf-layout')) warnings.push('표 선과 글자 위치로 입력 칸을 추정했습니다. 작성본을 원본과 대조하세요.');
  if (!formFields.length) warnings.push('입력 필드를 찾지 못했습니다. 직접 입력할 수 있는 PDF 텍스트 필드나 검색 가능한 표 양식인지 확인하세요.');
  const coverage = {
    pagesTotal: pageCount,
    pagesWithNativeTextAnalyzed: pageTexts.filter((text) => text.trim()).length,
    pagesWithLayoutAnalyzed,
    layoutScanTruncated: layoutPagesSkipped > 0,
    scannedPageCount,
    scannedPagesWithoutOcr,
    fieldsBySource: Object.fromEntries(['pdf-widget', 'pdf-static', 'pdf-layout'].map((type) => [type, formFields.filter((field) => field.type === type).length])),
    inferredCount: formFields.filter((field) => field.confidence === 'inferred').length,
    reviewRequired: scannedPageCount > 0 || layoutPagesSkipped > 0 || formFields.some((field) => field.confidence === 'inferred') || warnings.length > 0 || !formFields.length,
  };
  return { format: 'pdf', fileName: safeFileName(file.name), sourceFormat: 'pdf', outputFormat: 'pdf', data: bytes, fields: formFields, pages: pageCount, coverage, extractedText: pageTexts.join('\n'), warnings, ready: formFields.length > 0 };
}

async function analyzeSelectedFile() {
  if (!selectedFile) return;
  showStatus('파일을 브라우저 안에서 분석하고 있습니다. 파일 크기에 따라 잠시 걸릴 수 있어요.');
  analysisPanel.hidden = true;
  if (selectedFile.size > MAX_BYTES) throw new Error('파일 크기는 25MB까지 등록할 수 있습니다.');
  const bytes = new Uint8Array(await selectedFile.arrayBuffer());
  const ext = fileExtension(selectedFile.name);
  if (ext === 'pdf') analysis = await analyzePdfFile(selectedFile, bytes);
  else if (ext === 'hwp' || ext === 'hwpx') analysis = await analyzeHwpxFile(selectedFile, bytes);
  else throw new Error('HWP, HWPX, PDF 파일만 등록할 수 있습니다.');
  analysis.institution = institutionInput.value.trim() || '기관 미지정';
  analysis.originalName = selectedFile.name;
  analysis.size = selectedFile.size;
  analysis.id = crypto.randomUUID();
  renderAnalysis();
  welcomePanel.hidden = true;
  showStatus(analysis.ready ? `항목 ${analysis.fields.length}개를 찾았습니다. 내용을 확인한 뒤 양식함에 저장하세요.` : '자동 입력 항목을 찾지 못했습니다. 원본 양식을 확인하세요.');
}

function renderAnalysis() {
  const canSave = analysis.fields.length > 0;
  const coverage = analysis.coverage;
  const coverageDetail = coverage?.fieldsBySource
    ? `<span>PDF 입력란 ${coverage.fieldsBySource['pdf-widget'] || 0}개 · 밑줄 ${coverage.fieldsBySource['pdf-static'] || 0}개 · 표 위치 ${coverage.fieldsBySource['pdf-layout'] || 0}개</span>${coverage.scannedPagesWithoutOcr ? `<strong>검색 글자 없는 스캔 ${coverage.scannedPagesWithoutOcr}쪽은 OCR 없이 확인되지 않았습니다.</strong>` : ''}${coverage.layoutScanTruncated ? '<strong>20쪽 이후 표 분석은 생략됐습니다.</strong>' : ''}`
    : coverage ? `<span>HWPX 구역 ${coverage.sectionsAnalyzed}개 · 표 입력 칸 ${coverage.tableCandidates}개</span>` : '';
  const coverageExtent = coverage?.pagesWithLayoutAnalyzed !== undefined
    ? `총 ${coverage.pagesTotal}쪽 · 표 구조 ${coverage.pagesWithLayoutAnalyzed}쪽 확인`
    : `HWPX 구역 ${coverage?.sectionsAnalyzed || 0}개 분석`;
  const coveragePanel = coverage ? `<div class="coverage-summary"><b>분석 범위</b><span>${coverageExtent}</span>${coverageDetail}<small>자동 감지 결과입니다. 모든 입력 칸이 탐지되었는지 원본과 대조하세요.</small></div>` : '';
  const needsReview = Boolean(coverage?.reviewRequired || analysis.warnings.length);
  analysisPanel.innerHTML = `<div class="analysis-head"><div><h2>찾은 입력 항목 <span class="count">${analysis.fields.length}</span></h2><p>${escapeHtml(analysis.fileName)} · ${analysis.pages ? `총 ${analysis.pages}쪽 · ` : ''}찾은 항목 이름을 확인하세요.${needsReview ? ' · 원본 검토 필요' : ''}</p></div><div class="analysis-tools"><button class="small-button" id="cancelAnalysis" type="button">취소</button><button class="small-button solid" id="saveTemplate" type="button" ${canSave ? '' : 'disabled'}>양식함에 저장</button></div></div>${coveragePanel}${analysis.fields.length ? `<div class="field-list">${analysis.fields.map((field, index) => `<label class="field-row"><span><input class="field-include" type="checkbox" data-index="${index}" checked aria-label="${escapeHtml(field.label)} 사용"><input class="field-label" data-index="${index}" value="${escapeHtml(field.label)}" aria-label="항목 이름 수정"><small class="confidence ${field.confidence}">${field.confidence === 'observed' ? '문서에서 확인' : '자동 추정'}</small></span></label>`).join('')}</div>` : '<p class="panel-empty">찾은 항목이 없습니다. 양식 저장은 할 수 있지만 자동으로 채울 수 있는 칸이 없습니다.</p>'}${analysis.warnings.length ? `<ul class="warning-list">${analysis.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('')}</ul>` : ''}`;
  analysisPanel.hidden = false;
  $('#cancelAnalysis').addEventListener('click', () => { analysis = null; analysisPanel.hidden = true; showStatus(''); welcomePanel.hidden = false; });
  $('#saveTemplate').addEventListener('click', (event) => runAction(saveAnalyzedTemplate, event.currentTarget));
}

async function saveAnalyzedTemplate() {
  const labels = [...analysisPanel.querySelectorAll('.field-label')];
  const included = [...analysisPanel.querySelectorAll('.field-include')];
  const fields = analysis.fields.filter((_, index) => included[index].checked).map((field, index) => ({ ...field, label: labels[analysis.fields.indexOf(field)].value.trim() || field.label, order: index + 1 }));
  if (!fields.length) { showStatus('저장할 항목을 하나 이상 선택하세요.', true); return; }
  const button = $('#saveTemplate');
  button.disabled = true;
  try {
    const template = { ...analysis, fields, data: analysis.data.buffer.slice(analysis.data.byteOffset, analysis.data.byteOffset + analysis.data.byteLength), createdAt: Date.now() };
    delete template.extractedText;
    await putTemplate(template);
    savedItems = await allTemplates();
    renderLibrary();
    analysis = null;
    analysisPanel.hidden = true;
    selectedFile = null;
    fileInput.value = '';
    fileTitle.textContent = '양식 파일을 선택하세요';
    fileDetail.textContent = '여기로 끌어놓거나 파일 찾아보기';
    analyzeButton.disabled = true;
    showStatus('기관 양식함에 저장했습니다. 왼쪽 목록에서 골라 바로 작성할 수 있어요.');
    fillPanel.hidden = true;
    welcomePanel.hidden = false;
  } finally { button.disabled = false; }
}

function renderLibrary() {
  const query = $('#searchForms').value.trim().toLocaleLowerCase('ko');
  const filtered = savedItems.filter((item) => `${item.institution} ${item.fileName}`.toLocaleLowerCase('ko').includes(query));
  $('#templateCount').textContent = String(savedItems.length);
  if (!filtered.length) {
    libraryList.innerHTML = savedItems.length ? '<div class="empty-library"><b>검색 결과가 없어요</b></div>' : '<div class="empty-library"><span class="empty-glyph">□</span><b>아직 등록한 양식이 없어요</b><span>위 등록 영역에서 양식을 추가해 보세요.</span></div>';
    return;
  }
  const groups = new Map();
  for (const item of filtered.sort((a, b) => b.createdAt - a.createdAt)) groups.set(item.institution || '기관 미지정', [...(groups.get(item.institution || '기관 미지정') || []), item]);
  libraryList.innerHTML = [...groups].map(([institution, items]) => `<section class="form-group"><h3>${escapeHtml(institution)}<small>${items.length}개</small></h3>${items.map((item) => `<button class="library-item ${item.id === fillPanel.dataset.templateId ? 'active' : ''}" data-template-id="${escapeHtml(item.id)}" type="button"><span class="file-type ${item.format}">${escapeHtml(item.format.toUpperCase())}</span><span class="item-copy"><b>${escapeHtml(item.fileName)}</b><small>${item.fields.length}개 항목 · ${new Date(item.createdAt).toLocaleDateString('ko-KR')}</small></span><span class="item-arrow" aria-hidden="true">›</span></button>`).join('')}</section>`).join('');
  libraryList.querySelectorAll('[data-template-id]').forEach((button) => button.addEventListener('click', () => showTemplate(button.dataset.templateId)));
}

function profileValue(field, item) {
  const compact = String(field.label || '').replace(/[\s·_()-]/g, '').toLowerCase();
  if (/^(기관명|기관|소속기관|시설명|organization|institution)$/.test(compact)) return item.institution === '기관 미지정' ? '' : item.institution;
  if (/^(담당자|작성자|사회복지사|담당사회복지사|manager|author)$/.test(compact)) {
    try { return String(JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}').manager || ''); } catch { return ''; }
  }
  if (/^(작성일|작성일자|작성날짜|등록일|처리일|date)$/.test(compact)) return new Date().toLocaleDateString('sv-SE');
  return '';
}

function showTemplate(id) {
  const item = savedItems.find((entry) => entry.id === id);
  if (!item) return;
  fillPanel.dataset.templateId = id;
  fillPanel.hidden = false;
  welcomePanel.hidden = true;
  analysisPanel.hidden = true;
  const label = item.sourceFormat === 'hwp' ? 'HWP → HWPX' : item.format.toUpperCase();
  fillPanel.innerHTML = `<div class="fill-head"><div><h2>${escapeHtml(item.fileName)}</h2><p>${escapeHtml(item.institution)} · ${item.fields.length}개 항목 · ${label}</p></div><button id="deleteTemplate" class="danger-link" type="button">양식 삭제</button></div>${item.warnings?.length ? `<ul class="warning-list">${item.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('')}</ul>` : ''}<div class="fill-fields">${item.fields.map((field) => `<label class="fill-field"><span>${escapeHtml(field.label)}${field.required ? ' · 필수' : ''}</span><textarea data-field-key="${escapeHtml(field.key)}" rows="2" placeholder="내용을 입력하세요">${escapeHtml(profileValue(field, item))}</textarea></label>`).join('')}</div><button id="downloadFilled" class="primary-button" type="button">작성본 다운로드 <span aria-hidden="true">↓</span></button><p class="panel-empty">작성 내용은 이 화면에서만 사용하고 저장하지 않습니다. PDF 작성본은 이미지 글자라 검색·복사가 되지 않으니 내려받은 파일의 위치와 내용을 확인하세요.</p>`;
  renderLibrary();
  $('#deleteTemplate').addEventListener('click', (event) => runAction(() => removeTemplate(item), event.currentTarget));
  $('#downloadFilled').addEventListener('click', (event) => runAction(() => downloadFilled(item), event.currentTarget, '작성본 만드는 중…'));
}

async function removeTemplate(item) {
  if (!confirm(`“${item.fileName}” 양식을 이 브라우저에서 삭제할까요?`)) return;
  await deleteTemplate(item.id);
  savedItems = await allTemplates();
  fillPanel.hidden = true;
  fillPanel.dataset.templateId = '';
  welcomePanel.hidden = false;
  renderLibrary();
  showStatus('양식을 삭제했습니다.');
}

function makeTextImage(value, definition) {
  const width = Math.max(36, Math.ceil(Number(definition.width || 120)));
  const height = Math.max(14, Math.ceil(Number(definition.height || Number(definition.fontSize || 11) * 1.6)));
  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = height * scale;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('PDF 입력 이미지를 만들지 못했습니다.');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  let fontSize = Math.max(8, Math.min(height * .76, Number(definition.fontSize || 11))) * scale;
  context.fillStyle = '#111';
  context.textBaseline = 'middle';
  context.font = `${fontSize}px sans-serif`;
  while (context.measureText(value).width > canvas.width - 4 && fontSize > 8) { fontSize -= 1; context.font = `${fontSize}px sans-serif`; }
  context.fillText(value, 2, canvas.height / 2, canvas.width - 4);
  return base64ToBytes(canvas.toDataURL('image/png').split(',')[1]);
}

async function renderPdf(item, values) {
  const document = await PDFLib.PDFDocument.load(new Uint8Array(item.data));
  const form = document.getForm();
  for (const field of item.fields) {
    const value = String(values[field.key] ?? '');
    if (!value || !Number.isFinite(field.pageIndex)) continue;
    const page = document.getPages()[field.pageIndex];
    if (!page) continue;
    const widget = field.type === 'pdf-widget';
    const width = Math.max(20, Number(field.width || 0));
    const height = Math.max(10, Number(field.height || field.fontSize * 1.4 || 14));
    const x = Number(field.x || 0);
    const y = Number(field.y || 0) - (widget ? 0 : height * .62);
    page.drawRectangle({ x, y, width, height, color: PDFLib.rgb(1, 1, 1), ...(widget ? { borderColor: PDFLib.rgb(.45, .45, .45), borderWidth: .65 } : {}) });
    const image = await document.embedPng(makeTextImage(value, field));
    page.drawImage(image, { x: x + 1, y: y + 1, width: Math.max(1, width - 2), height: Math.max(1, height - 2) });
    if (widget) {
      const acro = form.getField(field.key);
      acro.enableReadOnly();
      for (const annotation of acro.acroField.getWidgets()) annotation.setFlagTo(2, true);
    }
  }
  return new Uint8Array(await document.save());
}

function replaceHwpxField(xml, field, value) {
  if (field.type === 'tag') {
    const token = field.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return xml.replace(new RegExp(`\\{\\{\\s*${token}\\s*\\}\\}`, 'g'), () => value);
  }
  if (field.type === 'blank' && field.sourceText) return xml.split(escapeXml(field.sourceText)).join(`${escapeXml(field.label)}: ${value}`);
  if (field.type === 'table-blank') {
    const document = new DOMParser().parseFromString(xml, 'application/xml');
    if (document.querySelector('parsererror')) return xml;
    const table = [...document.getElementsByTagNameNS('*', 'tbl')][field.tableIndex];
    const row = table && directChildrenByName(table, 'tr')[field.rowIndex];
    const cell = row && directChildrenByName(row, 'tc')[field.cellIndex];
    let textNode = cell && [...cell.getElementsByTagNameNS('*', 't')].find((node) => (node.textContent || '').trim() === field.sourceText);
    if (!textNode && !field.sourceText) {
      const run = cell && [...cell.getElementsByTagNameNS('*', 'run')].at(-1);
      if (run) {
        const prefix = run.prefix ? `${run.prefix}:` : '';
        textNode = document.createElementNS(run.namespaceURI, `${prefix}t`);
        run.appendChild(textNode);
      }
    }
    if (!textNode) return xml;
    textNode.textContent = String(value).replace(/\r?\n/g, ' ');
    return new XMLSerializer().serializeToString(document);
  }
  return xml;
}

async function renderHwpx(item, values) {
  const zip = await JSZip.loadAsync(new Uint8Array(item.data));
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !name.toLowerCase().endsWith('.xml')) continue;
    const body = /^Contents\/section\d+\.xml$/i.test(name);
    const original = await entry.async('text');
    let updated = item.fields.reduce((xml, field) => {
      const raw = String(values[field.key] ?? '');
      const encoded = field.type === 'table-blank' ? raw : raw.split(/\r?\n/).map(escapeXml).join(body ? '<hp:lineBreak/>' : ' ');
      return raw ? replaceHwpxField(xml, field, encoded) : xml;
    }, original);
    if (body && updated !== original) updated = updated.replace(/<hp:linesegarray>[\s\S]*?<\/hp:linesegarray>/g, '');
    if (updated !== original) zip.file(name, updated);
  }
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

async function downloadFilled(item) {
  const values = Object.fromEntries([...fillPanel.querySelectorAll('[data-field-key]')].map((textarea) => [textarea.dataset.fieldKey, textarea.value]));
  const output = item.format === 'pdf' ? await renderPdf(item, values) : await renderHwpx(item, values);
  const extension = item.format === 'pdf' ? 'pdf' : 'hwpx';
  const base = safeFileName(item.fileName.replace(/\.(hwp|hwpx|pdf)$/i, ''));
  const blob = new Blob([output], { type: item.format === 'pdf' ? 'application/pdf' : 'application/zip' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${base}_작성본.${extension}`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  showStatus('작성본을 만들었습니다. 내려받은 파일을 열어 항목 위치와 내용을 확인하세요.');
}

async function exportBackup() {
  if (!savedItems.length) { showStatus('백업할 양식이 없습니다.', true); return; }
  const zip = new JSZip();
  const manifest = [];
  for (const item of savedItems) {
    const archivePath = `forms/${safeFileName(item.id)}_${safeFileName(item.fileName)}`;
    zip.file(archivePath, new Uint8Array(item.data));
    const { data, ...metadata } = item;
    manifest.push({ ...metadata, dataPath: archivePath });
  }
  zip.file('manifest.json', JSON.stringify({ app: 'Dawith Form Desk', version: 1, exportedAt: new Date().toISOString(), templates: manifest }, null, 2));
  const backup = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const url = URL.createObjectURL(backup);
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = `dawith-양식함-${new Date().toLocaleDateString('sv-SE')}.zip`; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  showStatus('등록한 빈 양식과 항목 정보를 ZIP 백업으로 저장했습니다. 작성 내용은 백업에 포함하지 않습니다.');
}

function validateBackupManifest(manifest) {
  if (manifest.app !== 'Dawith Form Desk' || manifest.version !== 1 || !Array.isArray(manifest.templates) || manifest.templates.length > 500) {
    throw new Error('지원하지 않는 양식함 백업 형식입니다.');
  }
  return manifest.templates;
}

async function restoreBackupEntry(zip, entry) {
  if (typeof entry.id !== 'string' || typeof entry.fileName !== 'string' || typeof entry.institution !== 'string' || !['pdf', 'hwpx'].includes(entry.format) || !Array.isArray(entry.fields) || !entry.dataPath?.startsWith('forms/')) {
    throw new Error('백업의 양식 정보가 올바르지 않습니다.');
  }
  const storedFile = zip.file(entry.dataPath);
  if (!storedFile) throw new Error(`${entry.fileName || '양식 파일'} 원본을 백업에서 찾지 못했습니다.`);
  if (storedFile._data?.uncompressedSize > MAX_BYTES) throw new Error(`${entry.fileName || '양식 파일'} 크기가 지원 범위를 벗어났습니다.`);
  const data = await storedFile.async('uint8array');
  if (!data.length || data.length > MAX_BYTES) throw new Error(`${entry.fileName || '양식 파일'} 크기가 지원 범위를 벗어났습니다.`);
  const { dataPath, ...metadata } = entry;
  return { ...metadata, data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
}

async function importBackup(file) {
  if (!file) return;
  if (file.size > 100 * 1024 * 1024) throw new Error('백업 ZIP은 100MB까지 가져올 수 있습니다.');
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const manifestFile = zip.file('manifest.json');
  if (!manifestFile) throw new Error('Dawith 양식함 백업에서 manifest.json을 찾지 못했습니다.');
  if (manifestFile._data?.uncompressedSize > 2 * 1024 * 1024) throw new Error('양식 백업 설명 파일이 너무 큽니다.');
  const manifest = JSON.parse(await manifestFile.async('text'));
  const entries = validateBackupManifest(manifest);
  let restoredBytes = 0;
  const restored = [];
  for (const entry of entries) {
    const item = await restoreBackupEntry(zip, entry);
    restoredBytes += item.data.byteLength;
    if (restoredBytes > 100 * 1024 * 1024) throw new Error('압축을 푼 백업의 전체 크기가 100MB를 넘었습니다.');
    restored.push(item);
  }
  await putTemplates(restored);
  savedItems = await allTemplates();
  renderLibrary();
  showStatus(`${entries.length}개 양식을 가져왔습니다. 같은 양식 ID는 기존 항목을 갱신했습니다.`);
}

function setFile(file) {
  if (!file) return;
  selectedFile = file;
  analysis = null;
  analysisPanel.hidden = true;
  fillPanel.hidden = true;
  const size = formatSize(file.size);
  fileTitle.textContent = file.name;
  fileDetail.textContent = `${size} · 등록할 기관 이름을 입력해 주세요`;
  analyzeButton.disabled = false;
  institutionInput.focus();
  showStatus('');
}

dropZone.addEventListener('click', (event) => { if (event.target.closest('button')) return; fileInput.click(); });
dropZone.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); fileInput.click(); } });
$('#chooseFile').addEventListener('click', (event) => { event.stopPropagation(); fileInput.click(); });
fileInput.addEventListener('change', () => setFile(fileInput.files?.[0]));
for (const eventName of ['dragenter', 'dragover']) dropZone.addEventListener(eventName, (event) => { event.preventDefault(); dropZone.classList.add('dragging'); });
for (const eventName of ['dragleave', 'drop']) dropZone.addEventListener(eventName, (event) => { event.preventDefault(); dropZone.classList.remove('dragging'); });
dropZone.addEventListener('drop', (event) => setFile(event.dataTransfer?.files?.[0]));
analyzeButton.addEventListener('click', (event) => runAction(analyzeSelectedFile, event.currentTarget, '파일 분석 중…'));
$('#searchForms').addEventListener('input', renderLibrary);
$('#exportLibrary').addEventListener('click', (event) => runAction(exportBackup, event.currentTarget));
$('#importLibrary').addEventListener('click', () => $('#backupInput').click());
$('#backupInput').addEventListener('change', (event) => {
  const input = event.currentTarget;
  const file = input.files?.[0];
  runAction(() => importBackup(file)).finally(() => { input.value = ''; });
});

try {
  savedItems = await allTemplates();
  renderLibrary();
  const route = new URLSearchParams(window.location.search);
  const profile = (() => { try { return JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}'); } catch { return {}; } })();
  if (!institutionInput.value.trim()) institutionInput.value = String(profile.organization || '');
  const requestedFormat = route.get('format');
  if (requestedFormat === 'pdf') fileInput.accept = '.pdf,application/pdf';
  if (requestedFormat === 'hwp') fileInput.accept = '.hwp,.hwpx,application/haansofthwp';
  const templateId = route.get('template');
  if (templateId) {
    if (savedItems.some((item) => item.id === templateId)) showTemplate(templateId);
    fillPanel.scrollIntoView({ block: 'start' });
  } else if (route.get('tool') === 'register') {
    dropZone.scrollIntoView({ block: 'center' });
    dropZone.focus({ preventScroll: true });
    showStatus(requestedFormat === 'pdf' ? 'PDF 양식 등록 화면입니다. 파일을 선택해 분석하세요.' : requestedFormat === 'hwp' ? 'HWP·HWPX 양식 등록 화면입니다. 파일을 선택해 분석하세요.' : '양식 등록 화면입니다. 파일을 선택해 분석하세요.');
  } else if (route.get('tool') === 'library') {
    libraryList.scrollIntoView({ block: 'start' });
  } else if (route.get('tool') === 'backup') {
    $('.backup-actions').scrollIntoView({ block: 'center' });
    $('#exportLibrary').focus({ preventScroll: true });
  }
} catch (error) {
  showStatus(`브라우저 저장소를 사용할 수 없습니다. 시크릿 모드나 저장소 권한을 확인하세요. ${error.message || ''}`, true);
}
