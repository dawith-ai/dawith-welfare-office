// Builds the lightweight Windows release: Node runtime + app files + a tiny
// launcher, packed into a per-user NSIS installer and a portable exe, plus the
// latest.yml feed the in-app updater reads. Output goes to dist-win/.
//   npm run dist:win
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const { version } = pkg;
const out = path.join(root, 'dist-win');
const stage = path.join(out, 'stage');
const names = {
  setup: `Dawith-Welfare-Office-${version}-x64-Setup.exe`,
  portable: `Dawith-Welfare-Office-${version}-x64-Portable.exe`,
};

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) throw new Error(`Node ${process.version} is too old to bundle; node:sqlite needs 22.12+`);

const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
};

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
const appDir = path.join(stage, 'app');

// App files: the same list the Electron build packages, minus Electron-only
// modules, plus the lightweight runtime entry.
const electronOnly = new Set(['desktop/main.mjs', 'desktop/updater.mjs']);
for (const pattern of pkg.build.files) {
  if (pattern.startsWith('!') || electronOnly.has(pattern) || pattern === 'package.json') continue;
  if (pattern === 'src/**/*.mjs') {
    for (const file of fs.readdirSync(path.join(root, 'src')).filter((name) => name.endsWith('.mjs'))) copy(path.join(root, 'src', file), path.join(appDir, 'src', file));
    continue;
  }
  copy(path.join(root, pattern), path.join(appDir, pattern));
}
for (const file of ['desktop/lite.mjs', 'desktop/lite-updater.mjs']) copy(path.join(root, file), path.join(appDir, file));
fs.writeFileSync(path.join(appDir, 'package.json'), `${JSON.stringify({ name: pkg.name, version, private: true, license: pkg.license }, null, 2)}\n`);

// Runtime dependencies only (electron-updater belongs to the Electron build).
// PDF.js relies on this optional native package to provide DOMMatrix in Node.
const runtimeDeps = [...Object.keys(pkg.dependencies).filter((name) => name !== 'electron-updater'), '@napi-rs/canvas'];
// Kordoc's optional OCR, PDF rendering, image conversion, and QR engines are
// not used by local HWP/HWPX form analysis and add hundreds of megabytes.
const excludedOptionalRuntimeDeps = new Set([
  '@huggingface/tokenizers',
  '@hyzyla/pdfium',
  'onnxruntime-node',
  'sharp',
  'zxing-wasm',
]);
// Walk dependencies the way Node resolves them: nearest node_modules first,
// then each parent up to the project root.
function resolvePackage(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (dir === root || dir === path.dirname(dir)) throw new Error(`Cannot resolve ${name} from ${fromDir}`);
  }
}
function resolveOptionalPackage(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (dir === root || dir === path.dirname(dir)) return null;
  }
}
const packages = new Set();
const pending = runtimeDeps.map((name) => resolvePackage(name, root));
while (pending.length) {
  const dir = pending.pop();
  if (packages.has(dir)) continue;
  packages.add(dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  for (const dep of Object.keys(manifest.dependencies || {})) pending.push(resolvePackage(dep, dir));
  for (const dep of Object.keys(manifest.optionalDependencies || {})) {
    if (excludedOptionalRuntimeDeps.has(dep)) continue;
    const optionalPackage = resolveOptionalPackage(dep, dir);
    if (optionalPackage) pending.push(optionalPackage);
  }
}
for (const dir of packages) {
  const relative = path.relative(root, dir);
  fs.cpSync(dir, path.join(appDir, relative), { recursive: true, filter: (source) => !path.relative(dir, source).startsWith('node_modules') });
}
// Only the ESM build of docx is imported; drop the other formats, browser
// bundles and type definitions.
const prune = (dir, keep) => {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) if (!keep(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
};
prune(path.join(appDir, 'node_modules', 'docx', 'dist'), (name) => name.endsWith('.mjs'));
for (const dir of ['jszip/dist', 'pako/dist']) fs.rmSync(path.join(appDir, 'node_modules', dir), { recursive: true, force: true });

// Node runtime under its own process name so the installer can stop it
// without touching other Node processes.
copy(process.execPath, path.join(stage, 'runtime', 'dawith-runtime.exe'));
// The Windows Node installer ships no LICENSE file, so the text for the
// bundled version is kept in the repo.
const nodeLicense = path.join(root, 'build', 'lite', 'LICENSE.node.txt');
if (!fs.readFileSync(nodeLicense, 'utf8').includes('Node.js is licensed')) throw new Error('build/lite/LICENSE.node.txt is missing the Node.js license');
copy(nodeLicense, path.join(stage, 'runtime', 'LICENSE.node.txt'));

// One notices file with the license text of everything bundled.
const licenseText = (dir) => {
  const file = fs.readdirSync(dir).find((name) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(name));
  return file ? fs.readFileSync(path.join(dir, file), 'utf8').trim() : null;
};
const noticeFor = (dir, role) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const text = licenseText(dir) || `${manifest.license} license (declared in package.json; no license file is published with this version).`;
  return `${manifest.name} ${manifest.version} — ${manifest.license}${role ? ` — ${role}` : ''}\n\n${text}`;
};
const notices = [
  `Dawith Welfare Office ${version} — third-party notices`,
  `Node.js ${process.version} — MIT and bundled licenses — local runtime\n\nSee runtime/LICENSE.node.txt for the full text.`,
  `rhwp — MIT — HWP/HWPX engine\n\n${fs.readFileSync(path.join(root, 'public', 'vendor', 'rhwp', 'LICENSE'), 'utf8').trim()}\n\nComponents bundled in rhwp are listed in app/public/vendor/rhwp/THIRD_PARTY_LICENSES.md.`,
  noticeFor(path.join(root, 'node_modules', 'pdf-lib'), 'PDF merge/split (app/public/vendor/pdf-lib.min.js)'),
  ...['@pdf-lib/standard-fonts', '@pdf-lib/upng', 'tslib'].map((name) => path.join(root, 'node_modules', name)).filter((dir) => fs.existsSync(dir)).map((dir) => noticeFor(dir, 'bundled in pdf-lib.min.js')),
  ...[...packages].sort().map((dir) => noticeFor(dir)),
];
fs.writeFileSync(path.join(stage, 'THIRD_PARTY_NOTICES.txt'), `${notices.join(`\n\n${'='.repeat(72)}\n\n`)}\n`);

const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
execFileSync(csc, ['/nologo', '/optimize+', '/target:winexe', '/r:System.Windows.Forms.dll', `/out:${path.join(stage, 'Dawith Welfare Office.exe')}`, path.join(root, 'build', 'lite', 'Launcher.cs')], { stdio: 'inherit' });

function findMakensis() {
  const cache = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron-builder', 'Cache');
  const stack = [cache];
  while (stack.length) {
    const dir = stack.pop();
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === 'makensis.exe') return full;
      if (entry.isDirectory() && dir.split(path.sep).length - cache.split(path.sep).length < 3) stack.push(full);
    }
  }
  throw new Error('makensis.exe not found; run an electron-builder Windows build once to download NSIS');
}
const makensis = findMakensis();
// Antivirus scans of freshly staged files sometimes make makensis fail to read
// them; a short pause and retry gets past it.
const runMakensis = (args) => {
  for (let attempt = 1; ; attempt += 1) {
    try { return execFileSync(makensis, args, { stdio: 'inherit' }); } catch (error) {
      if (attempt === 3) throw error;
      console.warn(`makensis failed (attempt ${attempt}); retrying`);
      execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']);
    }
  }
};
for (const [script, outfile] of [['installer.nsi', names.setup], ['portable.nsi', names.portable]]) {
  runMakensis(['-V2', '-INPUTCHARSET', 'UTF8', `-DVERSION=${version}`, `-DSTAGE=${stage}`, `-DOUTFILE=${path.join(out, outfile)}`, path.join(root, 'build', 'lite', script)]);
}

// Same shape electron-builder writes, so both runtimes read one feed.
const setupPath = path.join(out, names.setup);
const sha512 = crypto.createHash('sha512').update(fs.readFileSync(setupPath)).digest('base64');
const size = fs.statSync(setupPath).size;
fs.writeFileSync(path.join(out, 'latest.yml'), [
  `version: ${version}`,
  'files:',
  `  - url: ${names.setup}`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  `path: ${names.setup}`,
  `sha512: ${sha512}`,
  `releaseDate: '${new Date().toISOString()}'`,
  '',
].join('\n'));

for (const file of [names.setup, names.portable]) console.log(`${file}  ${(fs.statSync(path.join(out, file)).size / 1048576).toFixed(1)}MB`);
