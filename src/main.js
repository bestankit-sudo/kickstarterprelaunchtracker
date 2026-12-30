/**
 * Kickstarter Pre-Launch Follower Tracker
 *
 * Reads one Kickstarter project page (pre-launch or live) and returns:
 * - Follower count (pre-launch page) or backer count (launched campaign)
 * - In "full" scope also the project name, creator, category, description and location
 *
 * Monetization: Pay Per Event (PPE) with two events, priced in the Apify Console:
 *   - "count-only": follower/backer counts only
 *   - "project-scraped": full project details
 * A run that cannot read the page pushes nothing, charges nothing and fails.
 *
 * The rules (what counts as ready, what is charged) are in extract.js and are
 * unit-tested there; the browser work is in page.js.
 */

import { Actor } from 'apify';
import { PlaywrightCrawler, log } from 'crawlee';
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

import {
    EVENT_COUNT_ONLY,
    EVENT_PROJECT_SCRAPED,
    SCOPE_COUNT,
    SCOPE_FULL,
    buildItem,
    chargeEventFor,
    createResultSink,
    extractFields,
} from './extract.js';
import { prepareForNavigation, readPageInDepth, saveDiagnostics, waitForProject } from './page.js';

chromium.use(StealthPlugin());

await Actor.init();

// ---------- Input ----------
const input = await Actor.getInput() ?? {};
const {
    url,
    dataScope = 'full',
    waitForSelectorTimeout = 30000,
    proxyConfiguration: proxyConfig,
} = input;

const scope = dataScope === 'count' ? SCOPE_COUNT : SCOPE_FULL;
const eventName = scope === SCOPE_COUNT ? EVENT_COUNT_ONLY : EVENT_PROJECT_SCRAPED;

if (!url) {
    throw new Error(
        'Missing required input "url". Please provide a Kickstarter project URL.',
    );
}

// Validate URL
const ksUrlPattern = /^https?:\/\/(www\.)?kickstarter\.com\/projects\/.+/i;
if (!ksUrlPattern.test(url)) {
    throw new Error(
        `Invalid URL: "${url}". Please provide a valid Kickstarter project URL ` +
        '(e.g. https://www.kickstarter.com/projects/creator-name/project-name)',
    );
}

// Normalise to www
const normalizedUrl = url.replace(
    /^https?:\/\/kickstarter\.com/,
    'https://www.kickstarter.com',
);

const requestedWaitMs = Number(waitForSelectorTimeout);
const waitMs = Number.isFinite(requestedWaitMs) && requestedWaitMs > 0 ? requestedWaitMs : 30000;
const waitSecs = Math.ceil(waitMs / 1000);

// ---------- Proxy (default to residential for anti-bot bypass) ----------
const proxyConfiguration = await Actor.createProxyConfiguration(
    proxyConfig ?? { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
);

// ---------- PPE: Check charging mode ----------
const chargingManager = Actor.getChargingManager();
const pricingInfo = chargingManager.getPricingInfo();

if (pricingInfo.isPayPerEvent) {
    const price = pricingInfo.perEventPrices?.[eventName];
    const priceNote = typeof price === 'number' ? ` ($${price})` : '';
    log.info(`Running in Pay Per Event mode. Event: "${eventName}"${priceNote}`);

    // If the user's spending limit cannot cover one result, loading the page
    // would cost proxy data and could never be paid for. Stop before that.
    if (chargingManager.calculateMaxEventChargeCountWithinLimit(eventName) <= 0) {
        await Actor.exit(
            `Stopped before loading the page: this run's maximum charge does not cover one "${eventName}" result. `
            + 'Nothing was charged for a result.',
        );
    }
}

// ---------- Result ----------
// At most one result is ever pushed (and charged), whatever the retries do.
const sink = createResultSink(async (item, event) => {
    if (event) await Actor.pushData(item, event);
    else await Actor.pushData(item);
});
const saveValue = (key, value, options) => Actor.setValue(key, value, options);

let outcome = null;
let lastFailure = null;

// ---------- Crawler ----------
const crawler = new PlaywrightCrawler({
    proxyConfiguration,
    headless: true,
    maxConcurrency: 1,
    navigationTimeoutSecs: waitSecs,
    // The handler below always ends on its own: the wait is capped at
    // `waitMs`, the reading at 10 s and the failure screenshot at about 10 s.
    requestHandlerTimeoutSecs: waitSecs + 30,
    // Two attempts in all. Every attempt is paid for in proxy data, and a run
    // that fails earns nothing.
    maxRequestRetries: 1,
    maxSessionRotations: 3,
    launchContext: {
        launcher: chromium,
        launchOptions: {
            args: [
                '--disable-gpu',
                '--no-sandbox',
                '--disable-setuid-sandbox',
            ],
        },
    },

    preNavigationHooks: [
        async ({ page }, gotoOptions) => {
            // Must be in place before the page loads, or the images, fonts
            // and trackers are downloaded anyway.
            await prepareForNavigation(page);
            // The page's own data arrives after its scripts run, so waiting
            // for the full "load" event (every image and tracker) buys nothing.
            gotoOptions.waitUntil = 'domcontentloaded';
        },
    ],

    async requestHandler({ page, request, response }) {
        log.info(`Reading ${request.url}`);

        const status = response?.status();
        if (status === 404 || status === 410) {
            // Loading it again would not help.
            request.noRetry = true;
            throw new Error(`Kickstarter has no project at this address (HTTP ${status}). Please check the URL.`);
        }

        const waited = await waitForProject(page, { timeoutMs: waitMs });

        if (waited.status === 'blocked') {
            await saveDiagnostics(page, 'BLOCKED', saveValue, log);
            throw new Error(
                `Blocked by anti-bot protection: ${waited.reason}. `
                + 'Check BLOCKED-PAGE in key-value store for screenshot.',
            );
        }
        if (waited.status === 'timeout') {
            await saveDiagnostics(page, 'FAILED', saveValue, log);
            throw new Error(
                `The project page did not finish loading within ${waitSecs} seconds. `
                + 'Check FAILED-PAGE in key-value store for screenshot.',
            );
        }

        const snapshot = await readPageInDepth(page);
        const { fields } = extractFields(snapshot);
        const item = buildItem({
            scope,
            url: request.url,
            fields,
            scrapedAt: new Date().toISOString(),
        });
        const event = chargeEventFor({ scope, item });

        const pushed = await sink.deliver(item, event);
        if (!pushed) {
            log.info('An earlier attempt already saved the result. Nothing more to push.');
            return;
        }

        outcome = { kind: waited.kind, item, event };
        log.info(`Page read as "${waited.kind}" after ${waited.waitedMs} ms.`, item);
        log.info(event
            ? `Data pushed to dataset. PPE event "${event}" charged (if PPE mode).`
            : 'Data pushed to dataset. Nothing was charged for it.');
    },

    async failedRequestHandler({ request }, error) {
        lastFailure = error?.message ?? String(error);
        log.error(`Request ${request.url} failed: ${lastFailure}`);
    },
});

// ---------- Run ----------
await crawler.run([normalizedUrl]);

if (!sink.delivered) {
    // No result means the run did not do its job: say so with a failed run,
    // so nobody reads an empty dataset as a success.
    const reason = (lastFailure ?? 'The page could not be read.').replace(/\s+$/, '');
    await Actor.fail(`No result. ${reason} Nothing was charged for a result.`);
}

const describeOutcome = () => {
    const { item, event } = outcome ?? {};
    if (!item) return 'Done. Result pushed to dataset.';
    if (scope === SCOPE_COUNT && !event) {
        return 'Done, but the page shows no follower or backer count. '
            + 'The result was saved with empty counts and was not charged.';
    }
    if (item.followerCount !== null) return `Done. ${item.followerCount} followers.`;
    if (item.backerCount !== null) return `Done. ${item.backerCount} backers.`;
    return 'Done. Project details saved; the page shows no follower or backer count.';
};

const statusMessage = describeOutcome();
log.info(statusMessage);
await Actor.exit(statusMessage);
