import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const languagePackage = path.dirname(require.resolve('@tesseract.js-data/kor'));
const defaultModel = path.join(languagePackage, '4.0.0', 'kor.traineddata.gz');
const compactModel = path.join(languagePackage, '4.0.0_best_int', 'kor.traineddata.gz');
const tesseractCorePackage = path.dirname(require.resolve('tesseract.js-core/package.json'));
const browserOnlyCoreBundles = [
  'tesseract-core-relaxedsimd.wasm.js',
  'tesseract-core-relaxedsimd-lstm.wasm.js',
  'tesseract-core-simd.wasm.js',
  'tesseract-core-simd-lstm.wasm.js',
  'tesseract-core.wasm.js',
  'tesseract-core-lstm.wasm.js',
];

if (!fs.existsSync(compactModel)) {
  throw new Error('Compact Korean OCR model is missing');
}

if (fs.existsSync(defaultModel)) {
  fs.rmSync(defaultModel);
  console.log('Removed unused default Korean OCR model from the Windows package');
}

for (const bundle of browserOnlyCoreBundles) {
  fs.rmSync(path.join(tesseractCorePackage, bundle), { force: true });
}

let removedSourceMaps = 0;
function removeSourceMaps(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      removeSourceMaps(target);
    } else if (entry.isFile() && entry.name.endsWith('.map')) {
      fs.rmSync(target);
      removedSourceMaps += 1;
    }
  }
}

removeSourceMaps(path.resolve('node_modules'));
console.log(`Removed ${browserOnlyCoreBundles.length} browser-only Tesseract OCR bundles and ${removedSourceMaps} source maps`);
