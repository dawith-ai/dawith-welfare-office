import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import JSZip from 'jszip';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = path.join(root, 'site');
const port = 4178;
const remoteBase = process.env.FORMS_BASE_URL?.replace(/\/$/, '');
const testOutputDir = process.env.FORMS_TEST_OUTPUT_DIR;
const hwpFixturePath = process.env.FORMS_HWP_FIXTURE;
const startUrl = process.env.FORMS_SHARE_URL || (remoteBase ? `${remoteBase}/` : `http://127.0.0.1:${port}/`);
const formsUrl = remoteBase ? `${remoteBase}/forms/` : `http://127.0.0.1:${port}/forms/`;
const workspaceUrl = remoteBase ? `${remoteBase}/workspace/` : `http://127.0.0.1:${port}/workspace/`;
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.json': 'application/json' };

const server = createServer(async (request, response) => {
  const urlPath = decodeURIComponent(new URL(request.url, `http://localhost:${port}`).pathname);
  const target = path.resolve(site, `.${urlPath}`);
  if (!target.startsWith(`${site}${path.sep}`) && urlPath !== '/') { response.writeHead(403).end(); return; }
  const filePath = urlPath === '/' || urlPath.endsWith('/') ? path.join(target, 'index.html') : target;
  try {
    const data = await readFile(filePath);
    response.writeHead(200, { 'content-type': mime[path.extname(filePath)] || 'application/octet-stream' }).end(data);
  } catch { response.writeHead(404).end(); }
});

async function hwpxFixture() {
  const zip = new JSZip();
  zip.file('mimetype', 'application/hwp+zip', { compression: 'STORE' });
  const cell = (text) => `<hp:tc><hp:subList><hp:p><hp:run>${text ? `<hp:t>${text}</hp:t>` : ''}</hp:run></hp:p></hp:subList></hp:tc>`;
  const row = (values) => `<hp:tr>${values.map((value) => cell(value)).join('')}</hp:tr>`;
  zip.file('Contents/section0.xml', `<?xml version="1.0" encoding="UTF-8"?><hs:sec xmlns:hs="urn:section" xmlns:hp="urn:para"><hp:p><hp:run><hp:t>Name: ________</hp:t></hp:run></hp:p><hp:p><hp:run><hp:t>{{기관명}}</hp:t></hp:run></hp:p><hp:tbl>${row(['성명', '연락처', '관계'])}${row(['', '', ''])}${row(['', '', ''])}</hp:tbl></hs:sec>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function hwpFixture() {
  const engine = await import('../public/vendor/rhwp/rhwp.js');
  await engine.default({ module_or_path: await readFile(new URL('../public/vendor/rhwp/rhwp_bg.wasm', import.meta.url)) });
  const document = engine.HwpDocument.createEmpty();
  document.createBlankDocument();
  document.insertText(0, 0, 0, '담당자: ________\n{{기관명}}');
  const bytes = Buffer.from(document.exportHwp());
  document.free();
  return bytes;
}

async function pdfFixture() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300, 220]);
  page.drawText('Applicant: __________', { x: 24, y: 180, font: await pdf.embedFont(StandardFonts.Helvetica), size: 10 });
  page.drawLine({ start: { x: 30, y: 75 }, end: { x: 270, y: 75 }, thickness: 1 });
  page.drawLine({ start: { x: 30, y: 35 }, end: { x: 270, y: 35 }, thickness: 1 });
  page.drawLine({ start: { x: 30, y: 75 }, end: { x: 30, y: 35 }, thickness: 1 });
  page.drawLine({ start: { x: 110, y: 75 }, end: { x: 110, y: 35 }, thickness: 1 });
  page.drawLine({ start: { x: 270, y: 75 }, end: { x: 270, y: 35 }, thickness: 1 });
  page.drawText('Name', { x: 45, y: 50, font: await pdf.embedFont(StandardFonts.Helvetica), size: 10 });
  pdf.getForm().createTextField('office').addToPage(page, { x: 24, y: 130, width: 140, height: 24 });
  pdf.getForm().createCheckBox('consent').addToPage(page, { x: 24, y: 90, width: 16, height: 16 });
  return Buffer.from(await pdf.save());
}

async function scannedPdfFixture() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const image = await pdf.embedPng(await readFile(path.join(root, 'tests/fixtures/scanned-welfare-form.png')));
  page.drawImage(image, { x: 0, y: 0, width: 595, height: 842 });
  return Buffer.from(await pdf.save());
}

if (!remoteBase) await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(6000);
await page.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
const pageErrors = [];
const outboundPosts = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('request', (request) => { if (request.method() === 'POST') outboundPosts.push(request.url()); });

try {
  await page.goto(startUrl, { waitUntil: 'domcontentloaded' });
  assert.equal(await page.locator('a[href="./forms/"]').count(), 1, 'product page keeps the direct browser form library link');
  assert.equal(await page.locator('a[href="./workspace/"]').count(), 2, 'product page links directly to the personalized web toolbox');
  const workspaceResponse = await page.goto(workspaceUrl, { waitUntil: 'domcontentloaded' });
  if (workspaceResponse?.status() !== 200) throw new Error(`Workspace page returned HTTP ${workspaceResponse?.status()}`);
  await page.locator('#organizationInput').fill('다위복지관');
  await page.locator('#managerInput').fill('김담당');
  await page.locator('.save-button').click();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('dawith-tools-profile-v1'))), { organization: '다위복지관', manager: '김담당' }, 'user profile is stored in this browser');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'workspace desktop view has no horizontal overflow');
  await page.screenshot({ path: '/tmp/workspace-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'workspace mobile view has no horizontal overflow');
  await page.screenshot({ path: '/tmp/workspace-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('.launch-card[href="../forms/?tool=register&format=hwp"]').click();
  await page.waitForURL(`${formsUrl}?tool=register&format=hwp`);
  assert.match(await page.locator('#fileInput').getAttribute('accept'), /\.hwp/);
  assert.equal(await page.locator('#institutionInput').inputValue(), '다위복지관', 'saved institution is applied on the tool launch');
  assert.match(await page.locator('#analysisStatus').innerText(), /HWP·HWPX/);
  await page.goto(startUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('a[href="./forms/"]').first().click();
  await page.waitForURL(formsUrl);
  const response = await page.goto(formsUrl, { waitUntil: 'domcontentloaded' });
  if (response?.status() !== 200) throw new Error(`Forms page returned HTTP ${response?.status()}`);
  await page.screenshot({ path: '/tmp/forms-desktop.png', fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'desktop view has no horizontal overflow');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile view has no horizontal overflow');
  await page.screenshot({ path: '/tmp/forms-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('#institutionInput').fill('다위복지관');
  const hwpx = await hwpxFixture();
  await page.locator('#fileInput').setInputFiles({ name: '상담기록.hwpx', mimeType: 'application/zip', buffer: hwpx });
  await page.locator('#analyzeButton').click();
  await page.locator('#saveTemplate').waitFor();
  assert.equal(await page.locator('.field-label').count(), 8, 'HWPX tags, labeled blanks, and six repeated table cells are found');
  assert.equal(await page.locator('.field-label').evaluateAll((nodes) => nodes.filter((node) => /^성명 \(\d번째 행\)$/.test(node.value)).length), 2, 'both blank body rows inherit the appropriate header labels');
  await page.locator('#saveTemplate').click();
  await page.locator('.library-item').first().click();
  await page.locator('[data-field-key="hwp_1"]').fill('첫 상담 내용');
  await page.locator('[data-field-key="기관명"]').fill('다위복지관');
  await page.locator('[data-field-key^="table_"]').first().fill('가족 이름');
  const hwpxDownload = page.waitForEvent('download', { timeout: 15000 });
  await page.locator('#downloadFilled').click();
  const hwpxFile = await hwpxDownload.catch(async (error) => { console.log('DOWNLOADSTATUS', await statusText(page)); throw error; });
  const hwpxOut = await JSZip.loadAsync(await readFile(await hwpxFile.path()));
  const section = await hwpxOut.file('Contents/section0.xml').async('text');
  assert.match(section, /첫 상담 내용/);
  assert.match(section, /가족 이름/);
  assert.match(section, /다위복지관/);
  assert.doesNotMatch(section, /\{\{기관명\}\}/);
  await page.reload();
  assert.equal(await page.locator('.library-item').count(), 1, 'saved template persists in IndexedDB after reload');

  await page.locator('#institutionInput').fill('다위복지관');
  await page.locator('#fileInput').setInputFiles({ name: '담당자양식.hwp', mimeType: 'application/haansofthwp', buffer: hwpFixturePath ? await readFile(hwpFixturePath) : await hwpFixture() });
  await page.locator('#analyzeButton').click();
  await page.locator('#saveTemplate').waitFor({ timeout: 15000 });
  const hwpFieldCount = await page.locator('.field-label').count();
  assert.ok(hwpFieldCount >= 2, `HWP is converted and at least two fields are found in browser WASM (found ${hwpFieldCount})`);
  const hwpLabels = await page.locator('.field-label').evaluateAll((nodes) => nodes.map((node) => node.value));
  if (hwpFixturePath) assert.deepEqual(hwpLabels, ['기관명', '담당자', '성명', '신청 사유', '연락처'], 'HWP headings and table blanks are all found');
  await page.locator('#saveTemplate').click();
  await page.locator('.library-item').filter({ hasText: '담당자양식.hwpx' }).waitFor();
  await page.goto(workspaceUrl, { waitUntil: 'domcontentloaded' });
  const savedFormShortcut = page.locator('.saved-item').filter({ hasText: '담당자양식.hwpx' });
  await savedFormShortcut.waitFor();
  await savedFormShortcut.click();
  await page.waitForURL(/\/forms\/\?template=/);
  assert.equal(await page.locator('.fill-field').filter({ hasText: '담당자' }).locator('textarea').inputValue(), '김담당', 'opening a saved form from the toolbox fills the user profile');
  await page.goto(formsUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('.library-item').filter({ hasText: '담당자양식.hwpx' }).click();
  const convertedFields = page.locator('[data-field-key]');
  for (let index = 0; index < await convertedFields.count(); index += 1) {
    await convertedFields.nth(index).fill(index === 0 ? '다위복지관' : `테스트 값 ${index}`);
  }
  const convertedDownload = page.waitForEvent('download', { timeout: 15000 });
  await page.locator('#downloadFilled').click();
  const convertedFile = await convertedDownload;
  if (testOutputDir) {
    await mkdir(testOutputDir, { recursive: true });
    await convertedFile.saveAs(path.join(testOutputDir, 'bumpis-hwp-output.hwpx'));
  }
  const convertedZip = await JSZip.loadAsync(await readFile(await convertedFile.path()));
  assert.ok(Object.keys(convertedZip.files).includes('Contents/section0.xml'), 'filled HWP download is a readable HWPX package');
  const convertedSection = await convertedZip.file('Contents/section0.xml').async('text');
  assert.match(convertedSection, /다위복지관/);

  await page.locator('#fileInput').setInputFiles({ name: '신청서.pdf', mimeType: 'application/pdf', buffer: await pdfFixture() });
  await page.locator('#institutionInput').fill('다위복지관');
  await page.locator('#analyzeButton').click();
  await page.locator('#saveTemplate').waitFor();
  const pdfFieldCount = await page.locator('.field-label').count();
  await page.screenshot({ path: '/tmp/forms-analysis-coverage.png' });
  if (pdfFieldCount < 3) console.log('PDFLABELS', await page.locator('.field-label').evaluateAll((nodes) => nodes.map((node) => node.value)));
  assert.ok(pdfFieldCount >= 3, `PDF widgets, underlined labels, and drawn table cells are found (found ${pdfFieldCount})`);
  assert.ok(await page.locator('.field-label').evaluateAll((nodes) => nodes.some((node) => node.value === 'Name')), 'vector table label is found even when other PDF fields already exist');
  await page.locator('#saveTemplate').click();
  await page.getByRole('button', { name: /신청서\.pdf/ }).click();
  await page.locator('[data-field-key="office"]').fill('Dawith Office');
  await page.locator('[data-field-key="pdf_2"]').fill('KIM');
  const tableField = await page.locator('[data-field-key^="pdf_layout_"]').first();
  await tableField.fill('TABLE VALUE');
  const pdfDownload = page.waitForEvent('download');
  await page.locator('#downloadFilled').click();
  const pdfFile = await pdfDownload;
  const writtenPdf = await PDFDocument.load(await readFile(await pdfFile.path()));
  assert.equal(writtenPdf.getPageCount(), 1);
  assert.equal(writtenPdf.getForm().getTextField('office').isReadOnly(), true, 'PDF text widget is locked after overlay');
  assert.equal(await page.locator('.library-item').count(), 3);

  await page.locator('#fileInput').setInputFiles({ name: '스캔신청서.pdf', mimeType: 'application/pdf', buffer: await scannedPdfFixture() });
  await page.locator('#institutionInput').fill('다위복지관');
  await page.locator('#analyzeButton').click();
  await page.locator('#saveTemplate').waitFor({ timeout: 60000 });
  const scannedLabels = await page.locator('.field-label').evaluateAll((nodes) => nodes.map((node) => node.value));
  if (!scannedLabels.length) console.log('SCANNED_PDF_ANALYSIS', await page.locator('#analysisPanel').innerText());
  assert.ok(scannedLabels.includes('이름'), `Korean OCR detects the scanned name field: ${scannedLabels.join(', ')}`);
  assert.match(await page.locator('#analysisPanel').innerText(), /한글 OCR로 분석/);
  await page.locator('#saveTemplate').click();
  await page.getByRole('button', { name: /스캔신청서\.pdf/ }).click();
  const scannedName = page.locator('[data-field-key^="pdf_layout_"]').first();
  await scannedName.fill('스캔 확인');
  const scannedDownload = page.waitForEvent('download');
  await page.locator('#downloadFilled').click();
  const scannedOutput = await PDFDocument.load(await readFile(await (await scannedDownload).path()));
  assert.equal(scannedOutput.getPageCount(), 1, 'scanned PDF output keeps the original page');
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('#deleteTemplate').click();
  assert.equal(outboundPosts.length, 0, 'no form file or contents are sent to a server');
  assert.deepEqual(pageErrors, [], `browser has no uncaught errors: ${pageErrors.join('; ')}`);

  const backupDownload = page.waitForEvent('download');
  await page.locator('#exportLibrary').click();
  const backupFile = await backupDownload;
  const backupBytes = await readFile(await backupFile.path());
  const backupZip = await JSZip.loadAsync(backupBytes);
  const manifest = JSON.parse(await backupZip.file('manifest.json').async('text'));
  assert.equal(manifest.templates.length, 3, 'backup contains all blank templates');
  assert.equal(manifest.templates.some((entry) => JSON.stringify(entry).includes('첫 상담 내용')), false, 'filled values are excluded from backup');

  const restorePage = await browser.newPage({ acceptDownloads: true });
  await restorePage.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
  await restorePage.goto(startUrl, { waitUntil: 'domcontentloaded' });
  await restorePage.goto(formsUrl, { waitUntil: 'domcontentloaded' });
  await restorePage.locator('#backupInput').setInputFiles({ name: 'dawith-양식함.zip', mimeType: 'application/zip', buffer: backupBytes });
  await restorePage.waitForFunction(() => document.querySelectorAll('.library-item').length === 3);
  assert.equal(await restorePage.locator('.library-item').count(), 3, 'backup restore recreates the form library in another browser profile');
  assert.match(await restorePage.locator('#analysisStatus').innerText(), /3개 양식을 가져왔습니다/);
  console.log('PASS browser form flow: HWP/HWPX/PDF analyze/register/fill/download; IndexedDB persistence; no outbound POST; no uncaught browser errors.');
} finally {
  await browser.close();
  if (!remoteBase) await new Promise((resolve) => server.close(resolve));
}

async function statusText(tab) { return tab.locator('#analysisStatus').innerText(); }
