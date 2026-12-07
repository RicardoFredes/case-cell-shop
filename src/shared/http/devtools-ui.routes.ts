import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';

const UI_FOLDER = new URL('../../../devtools-ui/', import.meta.url);

const FILES = {
  '/devtools/ui': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/devtools/ui/pico.min.css': { file: 'pico.min.css', contentType: 'text/css; charset=utf-8' },
} as const;

/**
 * Simulation panel for manual testing: a static page that only calls routes that already exist. Read from
 * disk on every request so an edit shows up on reload. The app registers it only outside production.
 */
export function registerDevtoolsUiRoutes(app: Pick<Hono, 'get'>): void {
  for (const [path, { file, contentType }] of Object.entries(FILES)) {
    app.get(path, async (c) => {
      const body = await readFile(fileURLToPath(new URL(file, UI_FOLDER)), 'utf8');
      return c.body(body, 200, { 'content-type': contentType, 'cache-control': 'no-store' });
    });
  }
}
