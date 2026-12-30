// End-to-end tests: the whole Actor is started as its own process, exactly
// as Apify starts it, and pointed at a fake Kickstarter on this machine.
// No request reaches the real site and no Apify credit is spent.
//
// Each test checks the things that cost money or mislead a customer:
// what was returned, what was charged, how many times the page was loaded,
// what was downloaded, how long it took, and how the run ended.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PROJECT_HOST, SCENARIOS, projectUrl, startFakeKickstarter } from './helpers/fake-kickstarter.js';
import { runActor } from './helpers/run-actor.js';

/** Run one scenario and hand back the run plus what the fake site saw. */
async function scrape(scenario, input = {}, extraEnv = {}) {
    const site = await startFakeKickstarter();
    try {
        const run = await runActor({ input: { url: projectUrl(scenario), ...input }, proxyUrl: site.proxyUrl, extraEnv });
        return {
            run,
            pageLoads: site.count({ host: PROJECT_HOST, path: SCENARIOS[scenario] }),
            fetched: (host, path) => site.count({ host, path }) > 0,
        };
    } finally {
        await site.close();
    }
}

/** Run the assertions; if one fails, attach the Actor's own log to it. */
function check(run, assertions) {
    try {
        assertions();
    } catch (error) {
        error.message += `\n--- last lines of the Actor log (storage: ${run.storageDir}) ---\n`
            + run.output.split('\n').slice(-30).join('\n');
        throw error;
    }
}

const charged = (run) => run.charges.map((c) => `${c.chargedCount} x ${c.eventName}`);

// A healthy run needs a browser start, one page and about 1.5 s of fake
// "loading". Anything near the 30 s page timeout means it sat waiting.
const PROMPT_MS = 20_000;

function assertNoWastedDownloads(fetched) {
    assert.equal(fetched('i.kickstarter.com', '/assets/footer-badge.png'), false, 'an image was downloaded');
    assert.equal(fetched('i.kickstarter.com', '/assets/hero.png'), false, 'an image was downloaded');
    assert.equal(fetched('a.kickstarter.com', '/assets/site.css'), false, 'a stylesheet was downloaded');
    assert.equal(fetched('a.kickstarter.com', '/assets/brand.woff2'), false, 'a font was downloaded');
    assert.equal(fetched('www.googletagmanager.com', '/gtm.js'), false, 'a marketing tracker was downloaded');
    assert.equal(fetched('cdn.segment.com', '/analytics.js'), false, 'a marketing tracker was downloaded');
    assert.equal(fetched('connect.facebook.net', '/en_US/fbevents.js'), false, 'a marketing tracker was downloaded');
    // Only what is on the skip list is skipped: a script from a host the
    // scraper knows nothing about is left alone.
    assert.equal(fetched('cdn.unlisted-vendor.example', '/library.js'), true, 'an unlisted host was blocked');
}

test('count mode, prelaunch page: returns the follower count promptly and charges once', async () => {
    const { run, pageLoads, fetched } = await scrape('prelaunch', { dataScope: 'count' });
    check(run, () => {
        assert.equal(run.exitCode, 0);
        assert.equal(run.items.length, 1);
        assert.equal(run.items[0].url, projectUrl('prelaunch'));
        assert.equal(run.items[0].followerCount, 1121);
        assert.equal(run.items[0].backerCount, null);
        assert.deepEqual(charged(run), ['1 x count-only']);
        assert.equal(pageLoads, 1);
        assert.ok(run.durationMs < PROMPT_MS, `took ${run.durationMs} ms`);
        assert.equal(fetched('a.kickstarter.com', '/assets/project-prelaunch.js'), true, 'the page script was blocked');
        assertNoWastedDownloads(fetched);
    });
});

test('full mode, prelaunch page: returns every field and charges once', async () => {
    const { run, pageLoads, fetched } = await scrape('prelaunch', { dataScope: 'full' });
    check(run, () => {
        assert.equal(run.exitCode, 0);
        assert.equal(run.items.length, 1);
        const { scrapedAt, ...item } = run.items[0];
        assert.deepEqual(item, {
            url: projectUrl('prelaunch'),
            projectName: 'Lantern Kite',
            creatorName: 'Test Maker',
            category: 'Games',
            subcategory: 'Mobile Games',
            projectDescription: 'A made-up prelaunch project used only by the tests.',
            followerCount: 1121,
            location: 'Barcelona, Spain',
            backerCount: null,
        });
        assert.match(scrapedAt, /^\d{4}-\d{2}-\d{2}T/);
        assert.deepEqual(charged(run), ['1 x project-scraped']);
        assert.equal(pageLoads, 1);
        assert.ok(run.durationMs < PROMPT_MS, `took ${run.durationMs} ms`);
        assertNoWastedDownloads(fetched);
    });
});

test('count mode, live campaign: returns the backer count without waiting', async () => {
    const { run, pageLoads } = await scrape('live', { dataScope: 'count' });
    check(run, () => {
        assert.equal(run.exitCode, 0);
        assert.equal(run.items.length, 1);
        assert.equal(run.items[0].followerCount, null);
        assert.equal(run.items[0].backerCount, 363);
        assert.deepEqual(charged(run), ['1 x count-only']);
        assert.equal(pageLoads, 1);
        assert.ok(run.durationMs < PROMPT_MS, `took ${run.durationMs} ms`);
    });
});

test('full mode, live campaign: reads the fields from the page data', async () => {
    const { run, pageLoads } = await scrape('live', { dataScope: 'full' });
    check(run, () => {
        assert.equal(run.exitCode, 0);
        assert.equal(run.items.length, 1);
        const { scrapedAt, ...item } = run.items[0];
        assert.deepEqual(item, {
            url: projectUrl('live'),
            projectName: 'Flying Lantern',
            creatorName: 'Test Maker',
            category: 'Design',
            subcategory: 'Product Design',
            projectDescription: 'A made-up live campaign used only by the tests.',
            followerCount: null,
            location: 'Hong Kong, Hong Kong',
            backerCount: 363,
        });
        assert.deepEqual(charged(run), ['1 x project-scraped']);
        assert.equal(pageLoads, 1);
        assert.ok(run.durationMs < PROMPT_MS, `took ${run.durationMs} ms`);
    });
});

test('count mode, page with no follower count shown: returns blanks and does not charge', async () => {
    const { run, pageLoads } = await scrape('hiddenCount', { dataScope: 'count' });
    check(run, () => {
        assert.equal(run.exitCode, 0);
        assert.equal(run.items.length, 1);
        assert.equal(run.items[0].followerCount, null);
        assert.equal(run.items[0].backerCount, null);
        assert.deepEqual(charged(run), []);
        assert.equal(pageLoads, 1);
        assert.ok(run.durationMs < PROMPT_MS, `took ${run.durationMs} ms`);
    });
});

test('full mode, page with no follower count shown: returns the other fields and charges once', async () => {
    const { run, pageLoads } = await scrape('hiddenCount', { dataScope: 'full' });
    check(run, () => {
        assert.equal(run.exitCode, 0);
        assert.equal(run.items.length, 1);
        assert.equal(run.items[0].projectName, 'Quiet Lantern');
        assert.equal(run.items[0].followerCount, null);
        assert.deepEqual(charged(run), ['1 x project-scraped']);
        assert.equal(pageLoads, 1);
        assert.ok(run.durationMs < PROMPT_MS, `took ${run.durationMs} ms`);
    });
});

test('blocked by the bot check: fails the run, charges nothing, tries at most twice', async () => {
    const { run, pageLoads } = await scrape('blocked', { dataScope: 'count' });
    check(run, () => {
        assert.notEqual(run.exitCode, 0, 'a run that got nothing must not report success');
        assert.equal(run.killed, false);
        assert.deepEqual(run.items, []);
        assert.deepEqual(charged(run), []);
        assert.ok(pageLoads >= 1 && pageLoads <= 2, `loaded the page ${pageLoads} times`);
    });
});

test('page never finishes loading: fails the run, charges nothing, tries at most twice', async () => {
    const { run, pageLoads } = await scrape('neverRenders', { dataScope: 'count', waitForSelectorTimeout: 5000 });
    check(run, () => {
        assert.notEqual(run.exitCode, 0, 'a run that got nothing must not report success');
        assert.equal(run.killed, false);
        assert.deepEqual(run.items, []);
        assert.deepEqual(charged(run), []);
        assert.ok(pageLoads >= 1 && pageLoads <= 2, `loaded the page ${pageLoads} times`);
    });
});

test('project page does not exist (404): fails the run, charges nothing, does not retry', async () => {
    const { run, pageLoads } = await scrape('notFound', { dataScope: 'full', waitForSelectorTimeout: 5000 });
    check(run, () => {
        assert.notEqual(run.exitCode, 0, 'a run that got nothing must not report success');
        assert.equal(run.killed, false);
        assert.deepEqual(run.items, []);
        assert.deepEqual(charged(run), []);
        assert.equal(pageLoads, 1);
    });
});

test('spending limit too low for one result: stops before loading the page', async () => {
    // Outside Apify the SDK prices every event at 1 USD, so a 0.50 USD limit
    // cannot pay for a single result.
    const { run, pageLoads } = await scrape('prelaunch', { dataScope: 'count' }, { ACTOR_MAX_TOTAL_CHARGE_USD: '0.5' });
    check(run, () => {
        assert.equal(run.exitCode, 0);
        assert.equal(run.killed, false);
        assert.deepEqual(run.items, []);
        assert.deepEqual(charged(run), []);
        assert.equal(pageLoads, 0, 'the page was loaded although the result could never be paid for');
    });
});
