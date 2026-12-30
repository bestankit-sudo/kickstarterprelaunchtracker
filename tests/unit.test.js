import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    buildItem,
    chargeEventFor,
    createResultSink,
    creatorFromTitle,
    decideReadiness,
    detectChallenge,
    extractFields,
    isGraphRequest,
    normalizeCurrentProject,
    parseCount,
    shouldBlockRequest,
} from '../src/extract.js';

// ---------------------------------------------------------------------------
// parseCount
// ---------------------------------------------------------------------------

test('parseCount reads plain and comma-grouped whole numbers', () => {
    assert.equal(parseCount('1,121 followers'), 1121);
    assert.equal(parseCount('363'), 363);
    assert.equal(parseCount('0 followers'), 0);
    assert.equal(parseCount('  12 Kickstarter followers'), 12);
    assert.equal(parseCount(363), 363);
    assert.equal(parseCount('1,234,567 backers'), 1234567);
});

test('parseCount refuses rounded or unreadable figures', () => {
    assert.equal(parseCount('1.2K followers'), null);
    assert.equal(parseCount('12K'), null);
    assert.equal(parseCount('3 M'), null);
    assert.equal(parseCount('followers'), null);
    assert.equal(parseCount(''), null);
    assert.equal(parseCount(null), null);
    assert.equal(parseCount(undefined), null);
    assert.equal(parseCount(12.5), null);
    assert.equal(parseCount(-4), null);
});

// ---------------------------------------------------------------------------
// normalizeCurrentProject
// ---------------------------------------------------------------------------

const PROJECT = { name: 'Lantern Kite', state: 'submitted', category: { name: 'Mobile Games', parent_name: 'Games' } };

test('normalizeCurrentProject accepts every shape Kickstarter uses', () => {
    assert.deepEqual(normalizeCurrentProject({ data: PROJECT }), PROJECT);
    assert.deepEqual(normalizeCurrentProject(PROJECT), PROJECT);
    assert.deepEqual(normalizeCurrentProject(JSON.stringify(PROJECT)), PROJECT);
    assert.deepEqual(normalizeCurrentProject(JSON.stringify({ data: PROJECT })), PROJECT);
    const escaped = JSON.stringify(PROJECT).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    assert.deepEqual(normalizeCurrentProject(escaped), PROJECT);
    // An object that was stringified in the page and still holds an escaped string.
    assert.deepEqual(normalizeCurrentProject(JSON.stringify(JSON.stringify(PROJECT))), PROJECT);
});

test('normalizeCurrentProject keeps an ampersand inside escaped text', () => {
    const project = { name: 'Salt &amp; Pepper', state: 'live' };
    const escaped = '{&quot;name&quot;:&quot;Salt &amp; Pepper&quot;,&quot;state&quot;:&quot;live&quot;}';
    assert.equal(normalizeCurrentProject(escaped).name, 'Salt & Pepper');
    assert.equal(normalizeCurrentProject(project).name, 'Salt &amp; Pepper');
});

test('normalizeCurrentProject returns null for anything else', () => {
    assert.equal(normalizeCurrentProject(undefined), null);
    assert.equal(normalizeCurrentProject(null), null);
    assert.equal(normalizeCurrentProject('not json'), null);
    assert.equal(normalizeCurrentProject('42'), null);
    assert.equal(normalizeCurrentProject([PROJECT]), null);
});

// ---------------------------------------------------------------------------
// creatorFromTitle
// ---------------------------------------------------------------------------

test('creatorFromTitle reads prelaunch and live titles', () => {
    assert.equal(creatorFromTitle('Lantern Kite by Test Maker — Kickstarter', 'Lantern Kite'), 'Test Maker');
    assert.equal(
        creatorFromTitle('Flying Lantern by Test Maker » Flying Lantern by Test Maker — Kickstarter', 'Flying Lantern'),
        'Test Maker',
    );
    assert.equal(creatorFromTitle('Lantern Kite by Test Maker | Kickstarter', null), 'Test Maker');
});

test('creatorFromTitle copes with "by" inside either name', () => {
    assert.equal(creatorFromTitle('Stand by Me by Day by Day Games — Kickstarter', 'Stand by Me'), 'Day by Day Games');
    assert.equal(creatorFromTitle('Just a moment...', 'Lantern Kite'), null);
    assert.equal(creatorFromTitle('', 'Lantern Kite'), null);
    assert.equal(creatorFromTitle(null, null), null);
});

// ---------------------------------------------------------------------------
// detectChallenge
// ---------------------------------------------------------------------------

test('detectChallenge recognises the bot-check page and nothing else', () => {
    assert.equal(detectChallenge({ title: 'Just a moment...' }), 'cloudflare');
    assert.equal(detectChallenge({ title: 'Attention Required! | Cloudflare' }), 'cloudflare');
    assert.equal(detectChallenge({ title: 'x', bodyTextStart: 'Verifying you are human. This may take a few seconds.' }), 'challenge');
    assert.equal(detectChallenge({ title: 'x', bodyTextStart: 'Enable JavaScript and cookies to continue' }), 'challenge');
    assert.equal(detectChallenge({ title: 'x', hasChallengeDom: true }), 'cloudflare-dom');
    assert.equal(detectChallenge({ title: 'Lantern Kite by Test Maker — Kickstarter', bodyTextStart: 'Notify me on launch' }), null);
    assert.equal(detectChallenge({}), null);
    assert.equal(detectChallenge(), null);
});

// ---------------------------------------------------------------------------
// shouldBlockRequest
// ---------------------------------------------------------------------------

const blocked = (url, resourceType = 'script') => shouldBlockRequest({ url, resourceType });

test('shouldBlockRequest drops images, fonts, styles, media and listed trackers', () => {
    assert.equal(blocked('https://i.kickstarter.com/assets/hero.png', 'image'), true);
    assert.equal(blocked('https://a.kickstarter.com/assets/site.css', 'stylesheet'), true);
    assert.equal(blocked('https://a.kickstarter.com/assets/brand.woff2', 'font'), true);
    assert.equal(blocked('https://v.kickstarter.com/video.mp4', 'media'), true);
    assert.equal(blocked('https://www.googletagmanager.com/gtm.js?id=1'), true);
    assert.equal(blocked('https://cdn.segment.com/analytics.js'), true);
    assert.equal(blocked('https://connect.facebook.net/en_US/fbevents.js'), true);
    assert.equal(blocked('https://region1.google-analytics.com/g/collect', 'xhr'), true);
});

test('shouldBlockRequest keeps the page, its scripts, its data call and unknown hosts', () => {
    assert.equal(blocked('https://www.kickstarter.com/projects/test-maker/lantern-kite', 'document'), false);
    assert.equal(blocked('https://a.kickstarter.com/assets/project-prelaunch.js'), false);
    assert.equal(blocked('https://www.kickstarter.com/graph', 'fetch'), false);
    assert.equal(blocked('https://cdn.unlisted-vendor.example/library.js'), false);
    assert.equal(blocked('https://notfacebook.com/x.js'), false);
    assert.equal(blocked('data:image/png;base64,AAAA', 'image'), false);
    assert.equal(blocked('not a url', 'image'), false);
});

test('shouldBlockRequest never touches the bot check or fraud-check vendors', () => {
    assert.equal(blocked('https://challenges.cloudflare.com/turnstile/v0/api.js'), false);
    assert.equal(blocked('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/img/x.png', 'image'), false);
    assert.equal(blocked('https://challenges.cloudflare.com/x.css', 'stylesheet'), false);
    assert.equal(blocked('https://static.cloudflareinsights.com/beacon.min.js'), false);
    assert.equal(blocked('https://www.kickstarter.com/cdn-cgi/challenge-platform/scripts/jsd/main.js'), false);
    assert.equal(blocked('https://www.kickstarter.com/cdn-cgi/images/trace/managed/js/transparent.gif', 'image'), false);
    assert.equal(blocked('https://www.kickstarter.com/cdn-cgi/styles/challenges.css', 'stylesheet'), false);
    assert.equal(blocked('https://cdn.siftscience.com/s.js'), false);
    assert.equal(blocked('https://js.stripe.com/v3/'), false);
    assert.equal(blocked('https://cdn.sk-diagnostics.com/x.js'), false);
    assert.equal(blocked('https://hexagon-analytics.com/x.js'), false);
});

test('isGraphRequest matches only the site\'s own data call', () => {
    assert.equal(isGraphRequest('https://www.kickstarter.com/graph'), true);
    assert.equal(isGraphRequest('https://www.kickstarter.com/graph?x=1'), true);
    assert.equal(isGraphRequest('https://www.kickstarter.com/graphics/logo.png'), false);
    assert.equal(isGraphRequest('https://example.com/graph'), false);
    assert.equal(isGraphRequest('nope'), false);
});

// ---------------------------------------------------------------------------
// extractFields
// ---------------------------------------------------------------------------

const PRELAUNCH_RAW = JSON.stringify({
    data: {
        name: 'Lantern Kite',
        state: 'submitted',
        location: 'Barcelona',
        creator: { id: 1 },
        category: { name: 'Mobile Games', parent_name: 'Games' },
    },
});

const prelaunchSnapshot = (overrides = {}) => ({
    title: 'Lantern Kite by Test Maker — Kickstarter',
    ogTitle: 'Coming soon: Lantern Kite',
    ogDescription: 'Meta description.',
    hasPrelaunchRoot: true,
    nameText: 'Lantern Kite',
    creatorText: 'Test Maker',
    descriptionText: 'Element description.',
    locationText: 'Barcelona, Spain',
    categoryText: 'Mobile Games',
    followersText: '1,121 followers',
    currentProjectRaw: PRELAUNCH_RAW,
    ...overrides,
});

const LIVE_RAW = JSON.stringify({
    name: 'Flying Lantern',
    blurb: 'Live blurb.',
    state: 'live',
    backers_count: 363,
    creator: { name: 'Test Maker' },
    location: { displayable_name: 'Hong Kong, Hong Kong', name: 'Hong Kong' },
    category: { name: 'Product Design', parent_name: 'Design' },
});

const liveSnapshot = (overrides = {}) => ({
    title: 'Flying Lantern by Test Maker » Flying Lantern by Test Maker — Kickstarter',
    ogTitle: 'Flying Lantern',
    ogDescription: 'Meta description.',
    hasPrelaunchRoot: false,
    currentProjectRaw: LIVE_RAW,
    ...overrides,
});

test('extractFields reads a prelaunch page', () => {
    const { isPrelaunch, fields } = extractFields(prelaunchSnapshot());
    assert.equal(isPrelaunch, true);
    assert.deepEqual(fields, {
        projectName: 'Lantern Kite',
        creatorName: 'Test Maker',
        category: 'Games',
        subcategory: 'Mobile Games',
        projectDescription: 'Element description.',
        followerCount: 1121,
        location: 'Barcelona, Spain',
        backerCount: null,
    });
});

test('extractFields reads a live campaign from the page data', () => {
    const { isPrelaunch, fields } = extractFields(liveSnapshot());
    assert.equal(isPrelaunch, false);
    assert.deepEqual(fields, {
        projectName: 'Flying Lantern',
        creatorName: 'Test Maker',
        category: 'Design',
        subcategory: 'Product Design',
        projectDescription: 'Live blurb.',
        followerCount: null,
        location: 'Hong Kong, Hong Kong',
        backerCount: 363,
    });
});

test('extractFields falls back to meta tags and the title', () => {
    const { fields } = extractFields(prelaunchSnapshot({
        nameText: null, creatorText: null, descriptionText: null, locationText: null, currentProjectRaw: null,
    }));
    assert.equal(fields.projectName, 'Lantern Kite');
    assert.equal(fields.creatorName, 'Test Maker');
    assert.equal(fields.projectDescription, 'Meta description.');
    assert.equal(fields.category, 'Mobile Games');
    assert.equal(fields.subcategory, null);
    assert.equal(fields.location, null);
});

test('extractFields uses a top-level category as the category, with no subcategory', () => {
    const raw = JSON.stringify({ name: 'X', state: 'live', backers_count: 1, category: { name: 'Games' } });
    const { fields } = extractFields(liveSnapshot({ currentProjectRaw: raw }));
    assert.equal(fields.category, 'Games');
    assert.equal(fields.subcategory, null);
});

test('extractFields never reports a follower count on a live page or backers on a prelaunch page', () => {
    assert.equal(extractFields(liveSnapshot({ followersText: '50 followers' })).fields.followerCount, null);
    assert.equal(extractFields(prelaunchSnapshot({ backersText: '12' })).fields.backerCount, null);
});

test('extractFields uses the fallback follower text only when the marked element is missing', () => {
    const fields = (overrides) => extractFields(prelaunchSnapshot(overrides)).fields;
    assert.equal(fields({ followersText: null, followersFallbackText: '87 followers' }).followerCount, 87);
    assert.equal(fields({ followersText: '1,121 followers', followersFallbackText: '87 followers' }).followerCount, 1121);
    assert.equal(fields({ followersText: null, followersFallbackText: null }).followerCount, null);
    assert.equal(fields({ followersText: '1.2K followers' }).followerCount, null);
});

test('extractFields treats a page with nothing on it as empty', () => {
    const { isPrelaunch, hasProjectData, fields } = extractFields({});
    assert.equal(isPrelaunch, false);
    assert.equal(hasProjectData, false);
    assert.equal(fields.projectName, null);
    assert.equal(fields.followerCount, null);
    assert.equal(fields.backerCount, null);
});

// ---------------------------------------------------------------------------
// decideReadiness
// ---------------------------------------------------------------------------

const quietGraph = { started: 1, inFlight: 0, msSinceLastDone: 5000 };

test('decideReadiness waits while the page cannot be read', () => {
    assert.deepEqual(decideReadiness({ snapshot: null }), { status: 'waiting' });
});

test('decideReadiness stops at once on the bot-check page', () => {
    assert.deepEqual(
        decideReadiness({ snapshot: { title: 'Just a moment...' } }),
        { status: 'blocked', reason: 'cloudflare' },
    );
});

test('decideReadiness is ready as soon as the follower count is on screen', () => {
    assert.deepEqual(
        decideReadiness({ snapshot: prelaunchSnapshot(), nameSeenForMs: 0, graph: { started: 1, inFlight: 1, msSinceLastDone: null } }),
        { status: 'ready', kind: 'prelaunch' },
    );
});

test('decideReadiness is ready at once on a live campaign', () => {
    assert.deepEqual(decideReadiness({ snapshot: liveSnapshot(), domReadyForMs: 0 }), { status: 'ready', kind: 'campaign' });
});

test('decideReadiness keeps waiting on a prelaunch page that has not filled in', () => {
    const empty = prelaunchSnapshot({ nameText: null, followersText: null });
    assert.deepEqual(decideReadiness({ snapshot: empty, nameSeenForMs: null, graph: quietGraph }), { status: 'waiting' });
});

test('decideReadiness accepts a missing follower count only once the page has settled', () => {
    const noCount = prelaunchSnapshot({ followersText: null });
    const decide = (nameSeenForMs, graph) => decideReadiness({ snapshot: noCount, nameSeenForMs, graph }).status;
    assert.equal(decide(500, quietGraph), 'waiting', 'name only just appeared');
    assert.equal(decide(5000, { started: 2, inFlight: 1, msSinceLastDone: 5000 }), 'waiting', 'a data call is still running');
    assert.equal(decide(5000, { started: 1, inFlight: 0, msSinceLastDone: 300 }), 'waiting', 'a data call only just finished');
    assert.equal(decide(5000, quietGraph), 'ready');
    assert.equal(decide(5000, { started: 0, inFlight: 0, msSinceLastDone: null }), 'waiting', 'no data call seen yet');
    assert.equal(decide(9000, { started: 0, inFlight: 0, msSinceLastDone: null }), 'ready', 'no data call ever came');
    assert.equal(decideReadiness({ snapshot: noCount, nameSeenForMs: 5000, graph: quietGraph }).kind, 'prelaunch-no-count');
});

test('decideReadiness waits on a page that is not recognisably a project', () => {
    assert.deepEqual(decideReadiness({ snapshot: { title: 'Kickstarter' }, domReadyForMs: 60000 }), { status: 'waiting' });
});

test('decideReadiness gives up waiting for backers on a campaign page that shows none', () => {
    const raw = JSON.stringify({ name: 'X', state: 'started' });
    const snapshot = liveSnapshot({ currentProjectRaw: raw });
    assert.equal(decideReadiness({ snapshot, domReadyForMs: 1000 }).status, 'waiting');
    assert.deepEqual(decideReadiness({ snapshot, domReadyForMs: 9000 }), { status: 'ready', kind: 'campaign-no-count' });
});

// ---------------------------------------------------------------------------
// buildItem and chargeEventFor
// ---------------------------------------------------------------------------

const FIELDS = extractFields(prelaunchSnapshot()).fields;
const AT = '2026-12-30T10:00:00.000Z';
const URL_ = 'https://www.kickstarter.com/projects/test-maker/lantern-kite';

test('buildItem returns four fields in count scope and ten in full scope', () => {
    assert.deepEqual(buildItem({ scope: 'count', url: URL_, fields: FIELDS, scrapedAt: AT }), {
        url: URL_, followerCount: 1121, backerCount: null, scrapedAt: AT,
    });
    assert.deepEqual(Object.keys(buildItem({ scope: 'full', url: URL_, fields: FIELDS, scrapedAt: AT })), [
        'url', 'projectName', 'creatorName', 'category', 'subcategory', 'projectDescription',
        'followerCount', 'location', 'backerCount', 'scrapedAt',
    ]);
});

test('chargeEventFor charges a count only when there is a count', () => {
    const item = (followerCount, backerCount) => ({ url: URL_, followerCount, backerCount, scrapedAt: AT });
    assert.equal(chargeEventFor({ scope: 'count', item: item(1121, null) }), 'count-only');
    assert.equal(chargeEventFor({ scope: 'count', item: item(null, 363) }), 'count-only');
    assert.equal(chargeEventFor({ scope: 'count', item: item(0, null) }), 'count-only');
    assert.equal(chargeEventFor({ scope: 'count', item: item(null, null) }), null);
});

test('chargeEventFor charges a full result only when the project was identified', () => {
    const full = buildItem({ scope: 'full', url: URL_, fields: FIELDS, scrapedAt: AT });
    assert.equal(chargeEventFor({ scope: 'full', item: full }), 'project-scraped');
    assert.equal(chargeEventFor({ scope: 'full', item: { ...full, followerCount: null } }), 'project-scraped');
    assert.equal(chargeEventFor({ scope: 'full', item: { ...full, projectName: null } }), null);
});

// ---------------------------------------------------------------------------
// createResultSink
// ---------------------------------------------------------------------------

test('createResultSink pushes and charges at most once, even when two attempts finish', async () => {
    const calls = [];
    const sink = createResultSink(async (...args) => { calls.push(args); });
    assert.equal(sink.delivered, false);
    const [first, second] = await Promise.all([
        sink.deliver({ n: 1 }, 'count-only'),
        sink.deliver({ n: 2 }, 'count-only'),
    ]);
    assert.equal(first, true);
    assert.equal(second, false);
    assert.equal(sink.delivered, true);
    assert.deepEqual(calls, [[{ n: 1 }, 'count-only']]);
});

test('createResultSink pushes without an event name when nothing is charged', async () => {
    const calls = [];
    const sink = createResultSink(async (...args) => { calls.push(args); });
    await sink.deliver({ n: 1 }, null);
    assert.deepEqual(calls, [[{ n: 1 }]]);
});

test('createResultSink lets a retry deliver when the first push failed', async () => {
    const calls = [];
    let failNext = true;
    const sink = createResultSink(async (...args) => {
        if (failNext) {
            failNext = false;
            throw new Error('storage unavailable');
        }
        calls.push(args);
    });
    await assert.rejects(sink.deliver({ n: 1 }, 'count-only'), /storage unavailable/);
    assert.equal(sink.delivered, false);
    assert.equal(await sink.deliver({ n: 1 }, 'count-only'), true);
    assert.equal(sink.delivered, true);
    assert.deepEqual(calls, [[{ n: 1 }, 'count-only']]);
});
