// Everything that touches the browser page: what is blocked, what is read,
// and how long the scraper waits. The decisions themselves live in extract.js.

import { decideReadiness, isGraphRequest, shouldBlockRequest } from './extract.js';

const POLL_MS = 300;
const READ_TIMEOUT_MS = 10_000;
const DIAGNOSTIC_TIMEOUT_MS = 5_000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Rejects when `promise` takes longer than `ms`. The promise itself is left to finish. */
export function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} took longer than ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const isPageGone = (error) => /has been closed|Target closed|browser has disconnected/i.test(error?.message ?? '');

const graphByPage = new WeakMap();

/**
 * Called before the page is loaded. Blocks what the scraper never reads
 * (images, fonts, styles, media, marketing trackers) so it is never downloaded
 * through the proxy, and starts counting the page's own data calls.
 */
export async function prepareForNavigation(page) {
    const graph = { started: 0, inFlight: 0, lastDoneAt: null };
    const pending = new Set();
    graphByPage.set(page, graph);

    page.on('request', (request) => {
        if (!isGraphRequest(request.url())) return;
        pending.add(request);
        graph.started += 1;
        graph.inFlight = pending.size;
    });
    const settle = (request) => {
        if (!pending.delete(request)) return;
        graph.inFlight = pending.size;
        graph.lastDoneAt = Date.now();
    };
    page.on('requestfinished', settle);
    page.on('requestfailed', settle);

    await page.route('**/*', async (route) => {
        const request = route.request();
        const block = shouldBlockRequest({ url: request.url(), resourceType: request.resourceType() });
        try {
            if (block) await route.abort();
            else await route.continue();
        } catch {
            // The page went away while the request was being handled.
        }
    });
}

/**
 * Runs inside the browser, so it must not use anything from this file.
 * The light reading is taken every poll; the deep one once, at the end.
 */
export function readPage({ deep }) {
    const textOf = (selector, root = document) => root.querySelector(selector)?.textContent?.trim() || null;
    const meta = (property) => document.querySelector(`meta[property="${property}"]`)?.getAttribute('content')?.trim() || null;

    const prelaunchRoot = document.querySelector('#react-prelaunch-root, [data-test-id="prelaunch-page"]');
    const nameElement = document.querySelector('[data-test-id="project-name"]');

    let currentProjectRaw = null;
    try {
        const current = window.current_project;
        if (typeof current === 'string') currentProjectRaw = current;
        else if (current && typeof current === 'object') currentProjectRaw = JSON.stringify(current);
    } catch {
        currentProjectRaw = null;
    }
    if (currentProjectRaw && currentProjectRaw.length > 2_000_000) currentProjectRaw = null;

    const snapshot = {
        title: document.title || '',
        hasChallengeDom: Boolean(document.querySelector('#challenge-running, #challenge-form, .cf-browser-verification')),
        hasPrelaunchRoot: Boolean(prelaunchRoot),
        nameText: nameElement?.textContent?.trim() || null,
        followersText: textOf('[data-test-id="followers-count"]'),
        currentProjectRaw,
        // Only read on a page that is not recognisably a project page.
        bodyTextStart: !prelaunchRoot && !currentProjectRaw ? (document.body?.innerText ?? '').slice(0, 800) : null,
    };
    if (!deep) return snapshot;

    let followersFallbackText = null;
    if (prelaunchRoot && !snapshot.followersText) {
        for (const element of prelaunchRoot.querySelectorAll('p, span, div, a')) {
            if (element.childElementCount > 0) continue;
            const value = element.textContent?.trim() ?? '';
            if (/^\d[\d,]*\s+followers?$/i.test(value)) {
                followersFallbackText = value;
                break;
            }
        }
    }

    const creatorElement = nameElement?.nextElementSibling;
    return {
        ...snapshot,
        ogTitle: meta('og:title'),
        ogDescription: meta('og:description'),
        creatorText: creatorElement?.tagName === 'P' ? creatorElement.textContent?.trim() || null : null,
        descriptionText: textOf('[data-test-id="project-description"]'),
        locationText: textOf('[data-test-id="project-location"]'),
        categoryText: textOf('[data-test-id="project-category"]'),
        followersFallbackText,
        backersText: textOf('[data-test-id="backers-count"], #backers_count'),
    };
}

/** Takes the full reading of the page, with a hard cap on how long that may take. */
export function readPageInDepth(page) {
    return withTimeout(page.evaluate(readPage, { deep: true }), READ_TIMEOUT_MS, 'Reading the page');
}

/**
 * Polls the page until it can be read, the bot check shows up, or the time
 * is up. It never waits past `timeoutMs`.
 * @returns {Promise<{ status: 'ready'|'blocked'|'timeout', kind?: string, reason?: string, waitedMs: number }>}
 */
export async function waitForProject(page, { timeoutMs }) {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const graph = graphByPage.get(page) ?? { started: 0, inFlight: 0, lastDoneAt: null };
    let domReadyAt = null;
    let nameSeenAt = null;

    for (;;) {
        let snapshot = null;
        try {
            const cap = Math.max(1000, Math.min(READ_TIMEOUT_MS, deadline - Date.now()));
            snapshot = await withTimeout(page.evaluate(readPage, { deep: false }), cap, 'Reading the page');
        } catch (error) {
            // A page that is still navigating cannot be read yet; try again.
            if (isPageGone(error)) throw error;
        }

        const now = Date.now();
        if (snapshot) {
            domReadyAt ??= now;
            if (snapshot.nameText) nameSeenAt ??= now;
            else nameSeenAt = null;
        }

        const decision = decideReadiness({
            snapshot,
            nameSeenForMs: nameSeenAt === null ? null : now - nameSeenAt,
            domReadyForMs: domReadyAt === null ? null : now - domReadyAt,
            graph: {
                started: graph.started,
                inFlight: graph.inFlight,
                msSinceLastDone: graph.lastDoneAt === null ? null : now - graph.lastDoneAt,
            },
        });
        if (decision.status !== 'waiting') return { ...decision, waitedMs: now - startedAt };
        if (now >= deadline) return { status: 'timeout', waitedMs: now - startedAt };
        await sleep(Math.min(POLL_MS, deadline - now));
    }
}

/**
 * Saves what the page looked like, for debugging a failed run. Each step is
 * capped so a stuck page cannot keep the run alive.
 * @param {(key: string, value: any, options: object) => Promise<void>} setValue
 */
export async function saveDiagnostics(page, prefix, setValue, log) {
    try {
        const screenshot = await page.screenshot({ timeout: DIAGNOSTIC_TIMEOUT_MS });
        await setValue(`${prefix}-PAGE`, screenshot, { contentType: 'image/png' });
        log.info(`Screenshot saved to the key-value store as ${prefix}-PAGE.`);
    } catch (error) {
        log.warning(`Could not save a screenshot: ${error.message}`);
    }
    try {
        const html = await withTimeout(page.content(), DIAGNOSTIC_TIMEOUT_MS, 'Reading the page HTML');
        await setValue(`${prefix}-HTML`, html, { contentType: 'text/html' });
        log.info(`Page HTML saved to the key-value store as ${prefix}-HTML.`);
    } catch (error) {
        log.warning(`Could not save the page HTML: ${error.message}`);
    }
}
