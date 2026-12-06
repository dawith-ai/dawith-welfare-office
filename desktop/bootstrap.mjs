import { app } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const tracePath = process.env.DAWITH_STARTUP_TRACE_FILE;
const trace = (message) => {
  if (!tracePath) return;
  try {
    mkdirSync(path.dirname(tracePath), { recursive: true });
    appendFileSync(tracePath, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch { /* test-only diagnostics must not affect app startup */ }
};

trace('electron-entry-loaded');
try {
  await import('./main.mjs');
  trace('desktop-main-imported');
} catch (error) {
  trace(`desktop-main-import-failed=${error?.stack ?? error}`);
  console.error('Dawith Welfare Office failed to load its desktop entry:', error);
  app.exit(1);
}
