import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function listModules(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listModules(fullPath);
    return entry.isFile() && entry.name.endsWith('.mjs') ? [fullPath] : [];
  });
}

function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

test('desktop runtime imports are production dependencies', () => {
  const runtimeFiles = [
    path.join(root, 'server.mjs'),
    ...listModules(path.join(root, 'desktop')),
    ...listModules(path.join(root, 'src')),
  ];
  const imports = new Set();

  for (const file of runtimeFiles) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      if (!specifier.startsWith('.') && !specifier.startsWith('node:') && specifier !== 'electron') {
        imports.add(packageName(specifier));
      }
    }
  }

  const undeclared = [...imports].filter((name) => !packageJson.dependencies?.[name]);
  assert.deepEqual(undeclared, [], 'Electron runtime packages must be listed under dependencies');
});

test('lightweight PDF.js runtime bundles its optional Node canvas polyfill', () => {
  const pdfjsPackage = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/pdfjs-dist/package.json'), 'utf8'));
  const buildScript = fs.readFileSync(path.join(root, 'scripts/build-lite.mjs'), 'utf8');

  assert.ok(pdfjsPackage.optionalDependencies?.['@napi-rs/canvas'], 'PDF.js must declare the Node canvas polyfill');
  assert.match(buildScript, /'@napi-rs\/canvas'/, 'lightweight runtime must include PDF.js canvas polyfill');
  assert.match(buildScript, /manifest\.optionalDependencies/, 'lightweight runtime must copy installed platform-specific optional packages');
});
