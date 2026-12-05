import { chromium } from 'playwright';
import os from 'node:os'; import fs from 'node:fs'; import path from 'node:path';
export const EXT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
export async function launch(dir) {
  const userDataDir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'whp-'));
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium', headless: true, viewport: { width: 1280, height: 900 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extId = sw.url().split('/')[2];
  return { ctx, sw, extId, userDataDir };
}
