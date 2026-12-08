import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const languagePackage = path.dirname(require.resolve('@tesseract.js-data/kor'));
const defaultModel = path.join(languagePackage, '4.0.0', 'kor.traineddata.gz');
const compactModel = path.join(languagePackage, '4.0.0_best_int', 'kor.traineddata.gz');

if (!fs.existsSync(compactModel)) {
  throw new Error('Compact Korean OCR model is missing');
}

if (fs.existsSync(defaultModel)) {
  fs.rmSync(defaultModel);
  console.log('Removed unused default Korean OCR model from the Windows package');
}
