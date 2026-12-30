// Runs the Actor exactly as Apify would (`node src/main.js`) but on this
// machine: its storage is a fresh temp folder, its traffic goes to the fake
// Kickstarter, and every pay-per-event charge is written to a local log
// instead of being billed. Nothing here talks to Apify.

import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Find a Chromium to drive. Order: KS_TEST_CHROMIUM, then the browser
 * Playwright itself would use (present after `npx playwright install
 * chromium`, and in the Apify image), then any Chromium already sitting in
 * Playwright's download cache.
 *
 * @returns {Promise<string>} The path of a Chromium binary.
 */
export async function findChromium() {
    if (process.env.KS_TEST_CHROMIUM) return process.env.KS_TEST_CHROMIUM;

    const { chromium } = await import('playwright');
    try {
        if (existsSync(chromium.executablePath())) return chromium.executablePath();
    } catch { /* fall through to the cache */ }

    const cacheDirs = [
        process.env.PLAYWRIGHT_BROWSERS_PATH,
        path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
        path.join(os.homedir(), '.cache', 'ms-playwright'),
    ].filter(Boolean);
    const binaries = [
        ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
        ['chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
        ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
        ['chrome-linux64', 'chrome'],
        ['chrome-linux', 'chrome'],
    ];
    for (const dir of cacheDirs) {
        if (!existsSync(dir)) continue;
        const builds = readdirSync(dir)
            .filter((name) => /^chromium-\d+$/.test(name))
            .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
        for (const build of builds) {
            for (const parts of binaries) {
                const candidate = path.join(dir, build, ...parts);
                if (existsSync(candidate)) return candidate;
            }
        }
    }
    throw new Error(
        'No Chromium found for the end-to-end tests. Run `npx playwright install chromium`, '
        + 'or set KS_TEST_CHROMIUM to a Chromium/Chrome binary.',
    );
}

const readJsonDir = (dir) => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .filter((name) => name.endsWith('.json') && !name.startsWith('__'))
        .sort()
        .map((name) => JSON.parse(readFileSync(path.join(dir, name), 'utf8')));
};

/**
 * Run the Actor once and collect what it did.
 *
 * @param {object} options
 * @param {object} options.input The Actor input (url, dataScope, ...).
 * @param {string} options.proxyUrl The fake Kickstarter proxy.
 * @param {number} [options.killAfterMs] Safety stop for a run that hangs.
 * @param {Record<string, string>} [options.extraEnv] Extra test settings for the
 *   Actor's environment, e.g. a spending limit.
 * @returns {Promise<{exitCode: number|null, killed: boolean, durationMs: number,
 *   items: object[], charges: object[], output: string, storageDir: string}>}
 */
export async function runActor({ input, proxyUrl, killAfterMs = 240_000, extraEnv = {} }) {
    const storageDir = mkdtempSync(path.join(os.tmpdir(), 'ks-actor-test-'));
    const inputDir = path.join(storageDir, 'key_value_stores', 'default');
    mkdirSync(inputDir, { recursive: true });
    writeFileSync(path.join(inputDir, 'INPUT.json'), JSON.stringify({
        ...input,
        proxyConfiguration: { useApifyProxy: false, proxyUrls: [proxyUrl] },
    }));

    // A minimal environment on purpose: no Apify token or other secret from
    // the developer's shell is passed to the child.
    const env = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
        CRAWLEE_STORAGE_DIR: storageDir,
        ACTOR_TEST_PAY_PER_EVENT: '1',
        ACTOR_USE_CHARGING_LOG_DATASET: '1',
        ...extraEnv,
    };
    if (process.env.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH;

    // The fake Kickstarter answers HTTPS with a throwaway self-signed
    // certificate. Rather than add a test switch to the Actor, the Actor is
    // handed a small launcher that starts the real Chromium with certificate
    // checks off. This browser only ever talks to the fake site.
    const launcher = path.join(storageDir, 'chromium-for-tests.sh');
    writeFileSync(launcher, '#!/bin/sh\nexec "$KS_TEST_REAL_CHROMIUM" "$@" --ignore-certificate-errors\n');
    chmodSync(launcher, 0o755);
    env.KS_TEST_REAL_CHROMIUM = await findChromium();
    env.CRAWLEE_DEFAULT_BROWSER_PATH = launcher;

    const startedAt = Date.now();
    const child = spawn(process.execPath, ['src/main.js'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });

    let killed = false;
    const killTimer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, killAfterMs);
    const exitCode = await new Promise((resolve) => { child.on('close', (code) => resolve(code)); });
    clearTimeout(killTimer);

    return {
        exitCode,
        killed,
        durationMs: Date.now() - startedAt,
        items: readJsonDir(path.join(storageDir, 'datasets', 'default')),
        charges: readJsonDir(path.join(storageDir, 'datasets', 'charging_log')),
        output,
        storageDir,
    };
}
