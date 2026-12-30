// A stand-in for Kickstarter that the tests use in place of the real site.
//
// It is a tiny local proxy. The scraper is told to send its traffic through
// it, so a request for https://www.kickstarter.com/... is answered here with
// a made-up page and never leaves this machine. Every HTTPS tunnel the
// browser opens, whatever host it asks for, is connected to a local server
// that only knows the fixtures below; nothing is ever forwarded, so no test
// request can reach the real Kickstarter, a tracker, or Apify.
//
// (Kickstarter is on browsers' built-in HTTPS-only list, so the test browser
// insists on HTTPS. The local server therefore answers with a throwaway
// self-signed certificate made at test time, and the test browser is started
// with certificate checks off. See run-actor.js.)
//
// The pages copy the STRUCTURE of the real ones (element ids, data-test-id
// names, the window.current_project shape, a /graph call that fills in the
// follower count). All the project content is invented.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const PROJECT_HOST = 'www.kickstarter.com';

/** Scenario name -> project path on the fake site. */
export const SCENARIOS = {
    prelaunch: '/projects/test-maker/lantern-kite',
    hiddenCount: '/projects/test-maker/quiet-lantern',
    neverRenders: '/projects/test-maker/stuck-lantern',
    blocked: '/projects/test-maker/walled-lantern',
    live: '/projects/test-maker/flying-lantern',
    notFound: '/projects/test-maker/missing-lantern',
};

export const projectUrl = (scenario) => `https://${PROJECT_HOST}${SCENARIOS[scenario]}`;

const escapeHtml = (text) => text
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

// What the real prelaunch page carries in window.current_project: no follower
// count, no creator name, no blurb. The location is a bare string.
const PRELAUNCH_PROJECT = {
    id: 1234567890,
    category: {
        id: 272,
        name: 'Mobile Games',
        analytics_name: 'Mobile Games',
        slug: 'games/mobile games',
        position: 4,
        parent_id: 12,
        parent_name: 'Games',
        color: 51627,
        urls: { web: { discover: 'https://www.kickstarter.com/discover/categories/games/mobile%20games' } },
    },
    fx_rate: 1,
    creator: { id: 987654321 },
    country: 'ES',
    location: 'Barcelona',
    name: 'Lantern Kite',
    state: 'submitted',
    slug: 'lantern-kite',
};

// What a live campaign page carries: everything except a follower count.
const LIVE_PROJECT = {
    id: 1234567891,
    name: 'Flying Lantern',
    blurb: 'A made-up live campaign used only by the tests.',
    goal: 10000,
    pledged: 45210,
    state: 'live',
    slug: 'flying-lantern',
    country: 'HK',
    backers_count: 363,
    creator: { id: 987654321, name: 'Test Maker', slug: 'test-maker' },
    location: {
        id: 24865698,
        name: 'Hong Kong',
        slug: 'hong-kong-hk',
        short_name: 'Hong Kong, Hong Kong',
        displayable_name: 'Hong Kong, Hong Kong',
        localized_name: 'Hong Kong',
        country: 'HK',
        state: 'Hong Kong',
        type: 'Town',
    },
    category: {
        id: 28,
        name: 'Product Design',
        analytics_name: 'Product Design',
        slug: 'design/product design',
        position: 5,
        parent_id: 7,
        parent_name: 'Design',
        color: 2577151,
    },
    prelaunch_activated: true,
    display_prelaunch: false,
};

// Third-party references every page carries. The scraper should skip the
// images, fonts, styles and marketing trackers (they are paid proxy traffic
// it does not need) and must leave everything else alone.
const PAGE_EXTRAS = `
<link rel="stylesheet" href="https://a.kickstarter.com/assets/site.css">
<link rel="preload" as="font" type="font/woff2" crossorigin href="https://a.kickstarter.com/assets/brand.woff2">
<style>@font-face { font-family: Brand; src: url("https://a.kickstarter.com/assets/brand.woff2"); } body { font-family: Brand, sans-serif; }</style>
<script async src="https://www.googletagmanager.com/gtm.js"></script>
<script async src="https://cdn.segment.com/analytics.js"></script>
<script async src="https://connect.facebook.net/en_US/fbevents.js"></script>
<script async src="https://cdn.unlisted-vendor.example/library.js"></script>`;

const FIXTURE_THIRD_PARTY_HOSTS = new Set([
    'www.googletagmanager.com',
    'cdn.segment.com',
    'connect.facebook.net',
    'cdn.unlisted-vendor.example',
]);

const prelaunchPage = ({ slug, appScenario, project = PRELAUNCH_PROJECT }) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${project.name} by Test Maker — Kickstarter</title>
<meta property="og:title" content="Coming soon: ${project.name}">
<meta property="og:description" content="A made-up prelaunch project used only by the tests.">
${PAGE_EXTRAS}
<script>window.current_project = "${escapeHtml(JSON.stringify(project))}";</script>
</head>
<body>
<div id="main_content" class="Campaign-state-submitted">
<main>
<div id="react-prelaunch-root" data-project-relay-id="UHJvamVjdC0xMjM0NTY3ODkw" data-slug="test-maker/${slug}"></div>
</main>
</div>
<img src="https://i.kickstarter.com/assets/footer-badge.png" alt="">
<script src="https://a.kickstarter.com/assets/project-prelaunch.js?scenario=${appScenario}"></script>
</body>
</html>`;

// The client-side app. Like the real one it turns window.current_project
// from an escaped JSON string into { data: {...} }, asks /graph for the rest,
// and only then draws the block the scraper reads.
const prelaunchApp = (scenario) => `
(function () {
    var unescape = function (s) {
        return s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    };
    if (typeof window.current_project === 'string') {
        window.current_project = { data: JSON.parse(unescape(window.current_project)) };
    }
    var root = document.getElementById('react-prelaunch-root');
    fetch('/graph', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operationName: 'PrelaunchPage', scenario: ${JSON.stringify(scenario)} }),
    }).then(function (r) { return r.json(); }).then(function (payload) {
        var p = payload.data.project;
        var html = '<div data-test-id="prelaunch-page">'
            + '<img data-test-id="project-image" src="https://i.kickstarter.com/assets/hero.png" alt="">'
            + '<h1 data-test-id="project-name">' + p.name + '</h1>'
            + '<p class="kds-type kds-type-heading-md kds-text-secondary">' + p.creator + '</p>'
            + '<p data-test-id="project-description">' + p.description + '</p>'
            + '<a data-test-id="project-location" href="/discover/places/barcelona-es">' + p.location + '</a>'
            + '<a data-test-id="project-category" href="/discover/categories/games/mobile%20games">' + p.category + '</a>';
        if (p.followersText) {
            html += '<p data-test-id="followers-count">' + p.followersText + '</p>';
        }
        html += '<button type="button">Notify me on launch</button></div>';
        root.innerHTML = html;
    });
})();`;

const GRAPH_PROJECTS = {
    prelaunch: {
        name: 'Lantern Kite',
        creator: 'Test Maker',
        description: 'A made-up prelaunch project used only by the tests.',
        location: 'Barcelona, Spain',
        category: 'Mobile Games',
        followersText: '1,121 followers',
    },
    hiddenCount: {
        name: 'Quiet Lantern',
        creator: 'Test Maker',
        description: 'A made-up prelaunch project that shows no follower count.',
        location: 'Barcelona, Spain',
        category: 'Mobile Games',
        followersText: null,
    },
};

const livePage = () => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Flying Lantern by Test Maker » Flying Lantern by Test Maker — Kickstarter</title>
<meta property="og:title" content="Flying Lantern">
<meta property="og:description" content="A made-up live campaign used only by the tests.">
${PAGE_EXTRAS}
<script>window.current_project = "${escapeHtml(JSON.stringify(LIVE_PROJECT))}";</script>
</head>
<body>
<div id="main_content" class="Campaign-state-live">
<main>
<div data-initial="{}"></div>
<img src="https://i.kickstarter.com/assets/hero.png" alt="">
<div><span>HK$ 45,210</span><span>pledged of HK$ 10,000 goal</span></div>
<div><span>363</span><span>backers</span></div>
<div><span>24</span><span>days to go</span></div>
<article data-test-id="reward-1"><h3>Early lantern</h3></article>
</main>
</div>
</body>
</html>`;

// The page a blocked visitor gets instead of the project (status 403).
const challengePage = () => `<!DOCTYPE html>
<html lang="en-US">
<head><meta charset="utf-8"><title>Just a moment...</title></head>
<body>
<div id="challenge-running"><h1>www.kickstarter.com</h1><p>Verifying you are human. This may take a few seconds.</p></div>
<noscript>Enable JavaScript and cookies to continue</noscript>
</body>
</html>`;

const notFoundPage = () => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>The page you were looking for doesn't exist (404) — Kickstarter</title></head>
<body><main><h1>Oh my goodness!</h1><p>We can't find this page.</p></main></body>
</html>`;

/** A self-signed certificate that lives only in a temp folder. */
function makeThrowawayCertificate() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ks-fake-cert-'));
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    try {
        execFileSync('openssl', [
            'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
            '-keyout', keyPath, '-out', certPath,
            '-days', '2', '-subj', '/CN=fake-kickstarter.test',
        ], { stdio: 'ignore' });
    } catch (error) {
        throw new Error(`The end-to-end tests need the openssl command to make a test certificate: ${error.message}`);
    }
    return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

/**
 * Start the fake site.
 *
 * @param {object} [options]
 * @param {number} [options.graphDelayMs] How long /graph takes to answer.
 * @returns {Promise<{proxyUrl: string, requests: Array, count: Function, close: Function}>}
 */
export async function startFakeKickstarter({ graphDelayMs = 1500 } = {}) {
    /** Every request the browser sent, in order. */
    const requests = [];
    const openSockets = new Set();
    const track = (server) => server.on('connection', (socket) => {
        openSockets.add(socket);
        socket.on('close', () => openSockets.delete(socket));
    });
    const listen = (server) => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });

    const send = (res, status, type, body) => {
        res.writeHead(status, {
            'content-type': type,
            'content-length': Buffer.byteLength(body),
            'cache-control': 'no-store',
        });
        res.end(body);
    };

    // The only place HTTPS requests are ever answered.
    const site = https.createServer(makeThrowawayCertificate(), (req, res) => {
        const host = String(req.headers.host ?? 'unknown.invalid').split(':')[0];
        const target = new URL(req.url, `https://${host}`);
        const urlPath = target.pathname;
        requests.push({ method: req.method, host, path: urlPath, at: Date.now() });

        if (host === PROJECT_HOST) {
            if (urlPath === SCENARIOS.prelaunch) {
                return send(res, 200, 'text/html; charset=utf-8', prelaunchPage({ slug: 'lantern-kite', appScenario: 'prelaunch' }));
            }
            if (urlPath === SCENARIOS.hiddenCount) {
                return send(res, 200, 'text/html; charset=utf-8', prelaunchPage({
                    slug: 'quiet-lantern',
                    appScenario: 'hiddenCount',
                    project: { ...PRELAUNCH_PROJECT, name: 'Quiet Lantern', slug: 'quiet-lantern' },
                }));
            }
            if (urlPath === SCENARIOS.neverRenders) {
                return send(res, 200, 'text/html; charset=utf-8', prelaunchPage({
                    slug: 'stuck-lantern',
                    appScenario: 'neverRenders',
                    project: { ...PRELAUNCH_PROJECT, name: 'Stuck Lantern', slug: 'stuck-lantern' },
                }));
            }
            if (urlPath === SCENARIOS.live) return send(res, 200, 'text/html; charset=utf-8', livePage());
            if (urlPath === SCENARIOS.blocked) return send(res, 403, 'text/html; charset=utf-8', challengePage());
            if (urlPath === SCENARIOS.notFound) return send(res, 404, 'text/html; charset=utf-8', notFoundPage());

            if (urlPath === '/graph' && req.method === 'POST') {
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', () => {
                    let scenario = null;
                    try { scenario = JSON.parse(body).scenario; } catch { /* not JSON */ }
                    const project = GRAPH_PROJECTS[scenario];
                    // A page that never renders: the data call is left hanging.
                    if (!project) return;
                    setTimeout(() => {
                        send(res, 200, 'application/json', JSON.stringify({ data: { project } }));
                    }, graphDelayMs);
                });
                return undefined;
            }
            return send(res, 404, 'text/plain', 'not found');
        }

        if (host === 'a.kickstarter.com' && urlPath === '/assets/project-prelaunch.js') {
            return send(res, 200, 'application/javascript', prelaunchApp(target.searchParams.get('scenario')));
        }
        // Fixture assets and trackers get an empty stub; the request is still
        // recorded above, which is what the tests look at. Anything else
        // (the test browser's own background calls, for one) is a 404.
        const fixtureHost = host.endsWith('.kickstarter.com') || FIXTURE_THIRD_PARTY_HOSTS.has(host);
        if (fixtureHost && urlPath.endsWith('.js')) return send(res, 200, 'application/javascript', '/* stub */');
        if (fixtureHost && urlPath.endsWith('.css')) return send(res, 200, 'text/css', 'body { margin: 0; }');
        if (fixtureHost && urlPath.endsWith('.png')) return send(res, 200, 'image/png', '');
        if (fixtureHost && urlPath.endsWith('.woff2')) return send(res, 200, 'font/woff2', '');
        return send(res, 404, 'text/plain', 'not found');
    });
    track(site);
    const sitePort = await listen(site);

    // The proxy the browser is pointed at. Plain-HTTP requests are refused;
    // every HTTPS tunnel is wired to the local server above, never outward.
    const proxy = http.createServer((req, res) => {
        send(res, 404, 'text/plain', 'the fake Kickstarter only speaks HTTPS');
    });
    proxy.on('connect', (req, clientSocket, head) => {
        const upstream = net.connect(sitePort, '127.0.0.1', () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        const drop = () => { upstream.destroy(); clientSocket.destroy(); };
        upstream.on('error', drop);
        clientSocket.on('error', drop);
    });
    track(proxy);
    const proxyPort = await listen(proxy);

    return {
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        requests,
        /** How many requests matched a filter, e.g. count({ host, path }). */
        count: (filter) => requests.filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v)).length,
        close: async () => {
            for (const socket of openSockets) socket.destroy();
            await Promise.all([proxy, site].map((server) => new Promise((resolve) => { server.close(resolve); })));
        },
    };
}
