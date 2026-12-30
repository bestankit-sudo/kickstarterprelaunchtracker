// Pure helpers: no browser and no Apify calls in this file, so every rule here
// can be unit-tested without loading a page.

export const SCOPE_COUNT = 'count';
export const SCOPE_FULL = 'full';

export const EVENT_COUNT_ONLY = 'count-only';
export const EVENT_PROJECT_SCRAPED = 'project-scraped';

// ---------------------------------------------------------------------------
// Request blocking (proxy data is the main cost of a run)
// ---------------------------------------------------------------------------

// Resource types the scraper never reads.
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'font', 'stylesheet', 'media']);

// Marketing and analytics hosts seen on Kickstarter project pages. Only hosts
// on this list are blocked by host; an unknown host is always let through.
const BLOCKED_TRACKER_DOMAINS = [
    'googletagmanager.com',
    'google-analytics.com',
    'analytics.google.com',
    'doubleclick.net',
    'connect.facebook.net',
    'facebook.com',
    'segment.com',
    'segment.io',
    'analytics.tiktok.com',
    'tiktokw.us',
    'snapchat.com',
    'sc-static.net',
    'reddit.com',
    'redditstatic.com',
    'platform.twitter.com',
    'ads-twitter.com',
    'mouseflow.com',
    'qualtrics.com',
    'intercom.io',
    'intercomcdn.com',
    'simpli.fi',
    'mountain.com',
    'trkn.us',
];

const matchesDomain = (host, domain) => host === domain || host.endsWith(`.${domain}`);

/**
 * True for a request that belongs to the site's bot check. These are never
 * blocked, whatever their resource type, so the blocking above only saves data
 * and never changes how the bot check behaves.
 */
export function isBotCheckRequest(url) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    const host = parsed.hostname.toLowerCase();
    return matchesDomain(host, 'cloudflare.com') || parsed.pathname.startsWith('/cdn-cgi/');
}

/**
 * Decides whether a request is aborted to save proxy data.
 * @param {{ url: string, resourceType: string }} request
 */
export function shouldBlockRequest({ url, resourceType }) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (isBotCheckRequest(url)) return false;
    if (BLOCKED_RESOURCE_TYPES.has(resourceType)) return true;
    const host = parsed.hostname.toLowerCase();
    return BLOCKED_TRACKER_DOMAINS.some((domain) => matchesDomain(host, domain));
}

/** True for Kickstarter's own data call that fills in a prelaunch page. */
export function isGraphRequest(url) {
    try {
        const parsed = new URL(url);
        return matchesDomain(parsed.hostname.toLowerCase(), 'kickstarter.com') && parsed.pathname === '/graph';
    } catch {
        return false;
    }
}

// ---------------------------------------------------------------------------
// Small parsers
// ---------------------------------------------------------------------------

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim().replace(/\s+/g, ' ') : null);

/**
 * Reads a whole number such as "1,121 followers" or 363.
 * Returns null for anything it cannot read exactly (for example "1.2K"), so a
 * rounded figure is never passed off as the real count.
 */
export function parseCount(value) {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
    }
    if (typeof value !== 'string') return null;
    const match = /(\d[\d,]*)(\.\d+)?\s*([kKmM]\b)?/.exec(value);
    if (!match) return null;
    if (match[2] || match[3]) return null;
    const number = Number(match[1].replace(/,/g, ''));
    return Number.isSafeInteger(number) ? number : null;
}

export function decodeHtmlEntities(value) {
    return value
        .replace(/&quot;/g, '"')
        .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

const parseJson = (value) => {
    try {
        return JSON.parse(value);
    } catch {
        return undefined;
    }
};

/**
 * Kickstarter puts the project in `window.current_project`. Depending on the
 * page and on whether its app has started, that is an object with a `data`
 * key, a bare object, or a JSON string that may still be HTML-escaped.
 * Returns the plain project object, or null.
 */
export function normalizeCurrentProject(raw) {
    let value = raw;
    for (let depth = 0; depth < 3 && typeof value === 'string'; depth++) {
        value = parseJson(value) ?? parseJson(decodeHtmlEntities(value)) ?? null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.data && typeof value.data === 'object' && !Array.isArray(value.data)) {
        value = value.data;
    }
    return value;
}

export const normalizeProjectName = (projectName) => text(projectName)?.replace(/^coming\s+soon:\s*/i, '').trim() || null;

/**
 * Reads the creator from a page title such as
 * "Flying Lantern by Test Maker » Flying Lantern by Test Maker — Kickstarter".
 */
export function creatorFromTitle(title, projectName) {
    let rest = text(title);
    if (!rest) return null;
    rest = rest.replace(/\s+[—–|-]\s+Kickstarter\s*$/i, '');
    rest = rest.split(' » ')[0].trim();
    const name = text(projectName);
    if (name && rest.toLowerCase().startsWith(`${name.toLowerCase()} by `)) {
        return text(rest.slice(name.length + 4));
    }
    const at = rest.toLowerCase().lastIndexOf(' by ');
    return at === -1 ? null : text(rest.slice(at + 4));
}

/**
 * Recognises the bot-check page. It is only used to stop early and to charge
 * nothing: the scraper does not try to get past it.
 * @returns {string|null} what gave it away, or null for a normal page
 */
export function detectChallenge({ title, bodyTextStart, hasChallengeDom } = {}) {
    const lowerTitle = (title ?? '').toLowerCase();
    if (lowerTitle.includes('just a moment') || lowerTitle.includes('attention required')) return 'cloudflare';
    const lowerBody = (bodyTextStart ?? '').toLowerCase();
    if (lowerBody.includes('verify you are human') || lowerBody.includes('verifying you are human')
        || lowerBody.includes('enable javascript and cookies')) {
        return 'challenge';
    }
    if (hasChallengeDom) return 'cloudflare-dom';
    return null;
}

// ---------------------------------------------------------------------------
// Page reading
// ---------------------------------------------------------------------------

function projectFields(project) {
    if (!project) return {};
    const location = typeof project.location === 'string'
        ? text(project.location)
        : text(project.location?.displayable_name) ?? text(project.location?.short_name) ?? text(project.location?.name);
    const categoryName = text(project.category?.name);
    const parentCategoryName = text(project.category?.parent_name);
    return {
        name: text(project.name),
        blurb: text(project.blurb),
        creatorName: text(project.creator?.name),
        // Kickstarter files a project under a leaf category ("Mobile Games")
        // whose parent is the primary one ("Games").
        category: parentCategoryName ?? categoryName,
        subcategory: parentCategoryName ? categoryName : null,
        location,
        backersCount: parseCount(project.backers_count),
        state: text(project.state),
    };
}

/**
 * Turns what was read from the page (see `readPage` in page.js) into the
 * fields of a result. Order of trust: the elements Kickstarter marks with
 * test ids, then `window.current_project`, then meta tags and the title.
 */
export function extractFields(snapshot = {}) {
    const fromProject = projectFields(normalizeCurrentProject(snapshot.currentProjectRaw));
    const isPrelaunch = Boolean(snapshot.hasPrelaunchRoot) || fromProject.state === 'submitted';

    const projectName = normalizeProjectName(snapshot.nameText)
        ?? normalizeProjectName(fromProject.name)
        ?? normalizeProjectName(snapshot.ogTitle);

    const creatorName = fromProject.creatorName
        ?? text(snapshot.creatorText)?.replace(/^by\s+/i, '')
        ?? creatorFromTitle(snapshot.title, projectName);

    const followerCount = isPrelaunch
        ? parseCount(snapshot.followersText) ?? parseCount(snapshot.followersFallbackText)
        : null;

    const backerCount = isPrelaunch
        ? null
        : fromProject.backersCount ?? parseCount(snapshot.backersText);

    return {
        isPrelaunch,
        state: fromProject.state ?? null,
        hasProjectData: Object.keys(fromProject).length > 0,
        fields: {
            projectName,
            creatorName: creatorName || null,
            category: fromProject.category ?? text(snapshot.categoryText),
            subcategory: fromProject.subcategory ?? null,
            projectDescription: text(snapshot.descriptionText) ?? fromProject.blurb ?? text(snapshot.ogDescription),
            followerCount,
            location: text(snapshot.locationText) ?? fromProject.location ?? null,
            backerCount,
        },
    };
}

// ---------------------------------------------------------------------------
// When is the page ready to read?
// ---------------------------------------------------------------------------

// A prelaunch page fills itself in after a data call. When the name is on
// screen and that call has been quiet this long, a missing follower count
// means Kickstarter is not showing one.
export const SETTLE_AFTER_NAME_MS = 2000;
export const SETTLE_AFTER_GRAPH_MS = 2000;
// Used when no data call was seen at all.
export const SETTLE_WITHOUT_GRAPH_MS = 8000;

/**
 * @param {object} state
 * @param {object|null} state.snapshot   latest reading of the page (null if it could not be read)
 * @param {number|null} state.nameSeenForMs  how long the project name has been on screen
 * @param {number|null} state.domReadyForMs  how long the page has been readable
 * @param {{ started: number, inFlight: number, msSinceLastDone: number|null }} state.graph
 * @returns {{ status: 'blocked'|'ready'|'waiting', kind?: string, reason?: string }}
 */
export function decideReadiness({ snapshot, nameSeenForMs = null, domReadyForMs = null, graph = {} }) {
    if (!snapshot) return { status: 'waiting' };

    const challenge = detectChallenge(snapshot);
    if (challenge) return { status: 'blocked', reason: challenge };

    const { isPrelaunch, hasProjectData, fields } = extractFields(snapshot);

    if (isPrelaunch) {
        if (fields.followerCount !== null) return { status: 'ready', kind: 'prelaunch' };
        if (nameSeenForMs === null || nameSeenForMs < SETTLE_AFTER_NAME_MS) return { status: 'waiting' };
        const { started = 0, inFlight = 0, msSinceLastDone = null } = graph;
        if (started === 0) {
            return nameSeenForMs >= SETTLE_WITHOUT_GRAPH_MS
                ? { status: 'ready', kind: 'prelaunch-no-count' }
                : { status: 'waiting' };
        }
        if (inFlight === 0 && msSinceLastDone !== null && msSinceLastDone >= SETTLE_AFTER_GRAPH_MS) {
            return { status: 'ready', kind: 'prelaunch-no-count' };
        }
        return { status: 'waiting' };
    }

    if (hasProjectData) {
        // A launched (or finished) campaign: its numbers come with the page.
        if (fields.backerCount !== null) return { status: 'ready', kind: 'campaign' };
        if (domReadyForMs !== null && domReadyForMs >= SETTLE_WITHOUT_GRAPH_MS) {
            return { status: 'ready', kind: 'campaign-no-count' };
        }
    }
    return { status: 'waiting' };
}

// ---------------------------------------------------------------------------
// Result and charging
// ---------------------------------------------------------------------------

/** Builds the dataset item for the chosen scope. */
export function buildItem({ scope, url, fields, scrapedAt }) {
    if (scope === SCOPE_COUNT) {
        return {
            url,
            followerCount: fields.followerCount ?? null,
            backerCount: fields.backerCount ?? null,
            scrapedAt,
        };
    }
    return {
        url,
        projectName: fields.projectName ?? null,
        creatorName: fields.creatorName ?? null,
        category: fields.category ?? null,
        subcategory: fields.subcategory ?? null,
        projectDescription: fields.projectDescription ?? null,
        followerCount: fields.followerCount ?? null,
        location: fields.location ?? null,
        backerCount: fields.backerCount ?? null,
        scrapedAt,
    };
}

/**
 * Which event a result is charged as, or null when the customer should not
 * pay for it. A count-only result with no count is free; a full result needs
 * at least the project's name.
 */
export function chargeEventFor({ scope, item }) {
    if (scope === SCOPE_COUNT) {
        return item.followerCount !== null || item.backerCount !== null ? EVENT_COUNT_ONLY : null;
    }
    return item.projectName ? EVENT_PROJECT_SCRAPED : null;
}

/**
 * Guards the dataset: whatever happens across retries, at most one result is
 * pushed (and so at most one charge is made) per run.
 */
export function createResultSink(push) {
    // `claimed` is taken synchronously so two attempts can never both push.
    // `delivered` turns true only once the push has gone through, and a push
    // that throws gives the claim back so a later attempt may try again.
    let claimed = false;
    let delivered = false;
    return {
        get delivered() {
            return delivered;
        },
        /** @returns {Promise<boolean>} false when a result was already pushed */
        async deliver(item, eventName) {
            if (claimed) return false;
            claimed = true;
            try {
                if (eventName) await push(item, eventName);
                else await push(item);
            } catch (error) {
                claimed = false;
                throw error;
            }
            delivered = true;
            return true;
        },
    };
}
