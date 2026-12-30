# Kickstarter Pre-Launch Follower Tracker

Track your Kickstarter pre-launch **"Notify Me" follower count** and project details automatically. Schedule it daily to monitor your campaign's pre-launch growth over time.

## Why this actor?

Every Kickstarter creator running ads to their pre-launch page needs to track daily follower growth — but Kickstarter's own dashboard gives you limited visibility. This actor solves that by:

- **Scraping the live follower count** from any Kickstarter pre-launch page
- **Extracting full project details**: name, creator, category, description, location
- **Working with both pre-launch AND live campaigns** (also captures backer count when available)
- **Outputting structured data** you can pipe into Notion, Google Sheets, or any analytics tool

## Use cases

- **Daily follower growth tracking** — Schedule this actor to run once per day and build a time series of your "Notify Me" count
- **Competitor monitoring** — Track how fast competing campaigns are growing their pre-launch audience
- **Ad performance correlation** — Compare daily follower growth against your Meta/TikTok ad spend
- **Launch readiness assessment** — Know exactly when you've hit your target follower count

## How to use

1. **Enter your Kickstarter project URL** — e.g. `https://www.kickstarter.com/projects/your-name/your-project`
2. **Run the actor** — it will launch a browser, load the page, and extract all available data
3. **Get structured results** — download as JSON, CSV, or Excel from the dataset

### Scheduling for daily tracking

To track follower growth over time:

1. Go to **Schedules** in your Apify Console
2. Create a new schedule (e.g., daily at 9:00 AM UTC)
3. Link it to this actor with your project URL as input
4. Use a **named dataset** so all runs append to the same dataset
5. Connect the dataset to Google Sheets or Notion via webhook/integration

## Output format

Output depends on the **Data Scope** you select:

### Count only (`count`)

Lightweight — returns just the counts. Fast and cheap.

| Field | Description |
|-------|-------------|
| `url` | The Kickstarter project URL |
| `followerCount` | **"Notify Me" count** (null if < 10, as Kickstarter hides it) |
| `backerCount` | Number of backers (live/completed projects) |
| `scrapedAt` | ISO 8601 timestamp of the scrape |

```json
{
    "url": "https://www.kickstarter.com/projects/creator/awesome-product",
    "followerCount": 847,
    "backerCount": null,
    "scrapedAt": "2026-03-04T10:30:00.000Z"
}
```

### Full details (`full`)

Returns all project details including counts.

| Field | Description |
|-------|-------------|
| `url` | The Kickstarter project URL |
| `projectName` | Project title |
| `creatorName` | Creator's name |
| `category` | Primary category (e.g., Technology, Design) |
| `subcategory` | Subcategory if available |
| `projectDescription` | Project blurb / short description |
| `followerCount` | **"Notify Me" count** (null if < 10, as Kickstarter hides it) |
| `location` | Creator's listed location |
| `backerCount` | Number of backers (live/completed projects) |
| `scrapedAt` | ISO 8601 timestamp of the scrape |

```json
{
    "url": "https://www.kickstarter.com/projects/creator/awesome-product",
    "projectName": "Awesome Product - The Future of Coffee Storage",
    "creatorName": "Awesome Creator",
    "category": "Technology",
    "subcategory": "Gadgets",
    "projectDescription": "A revolutionary modular storage system for coffee pods and beans.",
    "followerCount": 847,
    "location": "San Francisco, CA",
    "backerCount": null,
    "scrapedAt": "2026-03-04T10:30:00.000Z"
}
```

## Input configuration

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `dataScope` | string | No | `full` | `count` for counts only ($0.02), `full` for all details ($0.05) |
| `url` | string | Yes | — | Kickstarter project URL |
| `waitForSelectorTimeout` | integer | No | 30000 | Page load timeout in ms |
| `proxyConfiguration` | object | No | — | Proxy settings (residential recommended) |

## Tips

- **Kickstarter hides follower count below 10** — the actor will return `null` for `followerCount` until the project crosses 10 followers
- **Use residential proxies** for the most stable results if you're running this frequently
- **Use Apify integrations or webhooks** to automatically log each day's count into Notion, Google Sheets, or your own API
- The actor works with projects in **any state** — pre-launch, live, successfully funded, or canceled

## Cost

Pricing is **Pay Per Event** based on the data scope you choose:

| Data Scope | Price | What you get |
|------------|-------|-------------|
| Count only | $0.02/request | Follower + backer counts |
| Full details | $0.05/request | All project details + counts |

### When you are charged

You pay for a result, not for an attempt:

- **Count only** — charged when the run returns a follower or backer count. If the page shows no count, the result is still saved (with empty counts) and is **not** charged.
- **Full details** — charged when the run returns the project's details.
- **A run that cannot read the page** (blocked, timed out, or no project at that address) finishes as **failed**, saves no result and charges nothing for a result.
- **Maximum charge per run** — if the limit you set for a run is lower than the price of one result, the run stops before it loads the page.

## Technical details

- Built with [Crawlee](https://crawlee.dev) + Playwright (headless Chrome)
- Reads the counts from the rendered page, and the project details from the page plus the project data Kickstarter embeds in it
- Waits for Kickstarter's client-side rendering to finish instead of a fixed delay
- Skips images, fonts, stylesheets, video and marketing trackers to keep each run light
- One automatic retry on failure (2 attempts in all)
- A failed run keeps a screenshot and the page HTML in its key-value store (`FAILED-PAGE` / `FAILED-HTML`, or `BLOCKED-PAGE` / `BLOCKED-HTML`)

### Tests

```bash
npm test
```

The tests run the Actor against a small fake Kickstarter served on your own machine, so they need no proxy, no Apify account and no network. They need a Chromium that Playwright can start (`npx playwright install chromium`, or set `KS_TEST_CHROMIUM` to a Chromium or Chrome you already have).
