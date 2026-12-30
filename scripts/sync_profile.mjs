#!/usr/bin/env node
/**
 * Syncs public @IamSRC12 GitHub repositories into profile README.md:
 *   - Updates marker block <!-- AUTO-SYNC:START --> ... <!-- AUTO-SYNC:END -->
 *     with a compact live flagship release table and Saturday sync timestamp.
 *   - Keeps inline /releases/latest version labels on project cards fresh.
 *
 * Strictly public repositories only (private == false, archived == false, fork == false).
 * Zero external dependencies — requires Node.js 20+ (native fetch).
 *
 * Usage:
 *   node scripts/sync_profile.mjs             # update README.md only when data changes
 *   node scripts/sync_profile.mjs --dry-run   # preview generated table without writing
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const README_PATH = path.join(ROOT, 'README.md');

const OWNER = 'IamSRC12';
const API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const USER_AGENT = 'IamSRC12-profile-sync';
const EXCLUDED_REPOS = new Set(['IamSRC12', 'IamSRC12.github.io', '.github']);

const START_MARKER = '<!-- AUTO-SYNC:START -->';
const END_MARKER = '<!-- AUTO-SYNC:END -->';

const CURATED_ORDER = [
  'omnivault-tv',
  'railpipe',
  'clipboard-for-windows',
  'omnibox',
  'AetherPlay',
  'FireTV-PDF-Viewer',
  'GrabTube',
  'FireTV-CleanHome',
  'Quick-Convert-Pro',
  'Background-File-Organizer',
  'Gemini-Multi-Queue',
];

const DISPLAY_NAMES = {
  'omnivault-tv': 'OmniVault TV',
  railpipe: 'RailPipe',
  'clipboard-for-windows': 'Clipboard for Windows',
  omnibox: 'OmniBox',
};

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');

class RateLimitError extends Error {
  constructor(message, resetAt) {
    super(message);
    this.name = 'RateLimitError';
    this.resetAt = resetAt;
  }
}

function getHeaders() {
  const token = (process.env.GITHUB_TOKEN || '').trim();
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': USER_AGENT,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ghFetch(url, { allow404 = false, retries = 2 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { headers: getHeaders() });
    const remaining = res.headers.get('x-ratelimit-remaining');
    const resetHeader = res.headers.get('x-ratelimit-reset');
    const resetAt = resetHeader ? new Date(Number(resetHeader) * 1000).toISOString() : null;

    if (res.status === 404 && allow404) {
      return { ok: false, status: 404, data: null, headers: res.headers };
    }

    if (res.status === 429 || (res.status === 403 && remaining === '0')) {
      const retryAfter = Number(res.headers.get('retry-after') || 0);
      if (retryAfter > 0 && retryAfter <= 15 && attempt < retries) {
        console.warn(`Rate limited on ${url}; retrying in ${retryAfter}s...`);
        await sleep(retryAfter * 1000);
        continue;
      }
      throw new RateLimitError(
        `GitHub API rate limit reached (remaining=${remaining ?? 'unknown'}, reset=${resetAt ?? 'unknown'}).`,
        resetAt
      );
    }

    if (res.status >= 500 && attempt < retries) {
      await sleep(1000 * (attempt + 1));
      continue;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`GitHub API ${res.status} for ${url}: ${body.slice(0, 200)}`);
    }

    if (remaining !== null && Number(remaining) <= 5) {
      console.warn(`Low GitHub API rate limit remaining: ${remaining} (resets ${resetAt ?? 'soon'})`);
    }

    return { ok: true, status: res.status, data: await res.json(), headers: res.headers };
  }
  throw new Error(`Failed to fetch ${url} after ${retries + 1} attempts`);
}

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

async function ghFetchPaginated(initialUrl) {
  const items = [];
  let nextUrl = initialUrl;
  while (nextUrl) {
    const { data, headers } = await ghFetch(nextUrl);
    if (!Array.isArray(data)) break;
    items.push(...data);
    nextUrl = parseNextLink(headers.get('link'));
  }
  return items;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeMd(str) {
  return String(str ?? '').replace(/\|/g, '\\|');
}

function toDateOnly(iso) {
  return iso ? String(iso).slice(0, 10) : '—';
}

function formatCiCell(ci) {
  if (!ci || ci.status === 'none' || !ci.html_url) return '—';
  let label = '🟡 Running';
  if (ci.status === 'completed') {
    if (ci.conclusion === 'success') label = '🟢 Passing';
    else if (ci.conclusion === 'failure' || ci.conclusion === 'timed_out') label = '🔴 Failing';
    else label = `⚪ ${ci.conclusion || 'Neutral'}`;
  }
  return `[${label}](${ci.html_url})`;
}

async function fetchRepoRow(repo) {
  // Single paginated releases request provides both total downloads and the latest release,
  // saving one API call per repository compared to querying /releases/latest separately.
  const [allReleases, runsRes] = await Promise.all([
    ghFetchPaginated(`${API_BASE}/repos/${OWNER}/${repo.name}/releases?per_page=100`).catch((err) => {
      if (err instanceof RateLimitError) throw err;
      console.warn(`Could not list releases for ${repo.name}: ${err.message}`);
      return [];
    }),
    ghFetch(`${API_BASE}/repos/${OWNER}/${repo.name}/actions/runs?per_page=10`, { allow404: true }).catch((err) => {
      if (err instanceof RateLimitError) throw err;
      console.warn(`Could not fetch actions runs for ${repo.name}: ${err.message}`);
      return { ok: false, data: null };
    }),
  ]);

  const publishedReleases = (allReleases || []).filter((r) => !r.draft);
  let totalDownloads = 0;
  for (const rel of publishedReleases) {
    for (const asset of rel.assets || []) {
      totalDownloads += Number(asset.download_count || 0);
    }
  }

  const latestStable =
    publishedReleases
      .filter((r) => !r.prerelease)
      .sort((a, b) => String(b.published_at || b.created_at || '').localeCompare(String(a.published_at || a.created_at || '')))[0] ||
    null;

  let ci = { status: 'none', conclusion: null, html_url: null };
  if (runsRes.ok && runsRes.data && Array.isArray(runsRes.data.workflow_runs) && runsRes.data.workflow_runs.length > 0) {
    const runs = runsRes.data.workflow_runs;
    const preferred =
      runs.find((r) => r.name === 'CI' && r.status === 'completed' && r.conclusion !== 'skipped') ||
      runs.find((r) => r.status === 'completed' && r.conclusion !== 'skipped') ||
      runs.find((r) => r.name === 'CI' && r.conclusion !== 'skipped') ||
      runs[0];
    ci = {
      status: preferred.status || 'unknown',
      conclusion: preferred.conclusion || null,
      html_url: preferred.html_url || null,
    };
  }

  return {
    name: repo.name,
    displayName: DISPLAY_NAMES[repo.name] || repo.name,
    url: repo.html_url,
    latestTag: latestStable ? latestStable.tag_name : null,
    latestUrl: latestStable ? latestStable.html_url : null,
    totalDownloads,
    ci,
    pushedAt: repo.pushed_at || '',
    pushedDate: toDateOnly(repo.pushed_at),
  };
}

function sortRows(rows) {
  const rank = new Map(CURATED_ORDER.map((name, i) => [name.toLowerCase(), i]));
  return [...rows].sort((a, b) => {
    const ra = rank.has(a.name.toLowerCase()) ? rank.get(a.name.toLowerCase()) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.name.toLowerCase()) ? rank.get(b.name.toLowerCase()) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return String(b.pushedAt).localeCompare(String(a.pushedAt));
  });
}

function renderTableBody(rows) {
  const header = [
    '| Repo | Latest Version | Total Downloads | CI Status | Last Updated |',
    '| :--- | :--- | ---: | :--- | :--- |',
  ];
  const lines = rows.map((r) => {
    const repoCell = `[**${escapeMd(r.displayName)}**](${r.url})`;
    const versionCell = r.latestTag ? `[${escapeMd(r.latestTag)}](${r.latestUrl})` : '—';
    const dlCell = String(r.totalDownloads);
    const ciCell = formatCiCell(r.ci);
    return `| ${repoCell} | ${versionCell} | ${dlCell} | ${ciCell} | ${r.pushedDate} |`;
  });
  return [...header, ...lines].join('\n');
}

function extractExistingTableAndDate(readme) {
  const startIdx = readme.indexOf(START_MARKER);
  const endIdx = readme.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return { table: null, date: null };
  const inner = readme.slice(startIdx + START_MARKER.length, endIdx).trim();
  const dateMatch = inner.match(/Last updated (\d{4}-\d{2}-\d{2})/);
  const tableLines = inner
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|'))
    .join('\n');
  return { table: tableLines || null, date: dateMatch ? dateMatch[1] : null };
}

function syncInlineVersions(readme, rows) {
  let updated = readme;
  for (const r of rows) {
    if (!r.latestTag) continue;
    const repoRe = escapeRegExp(r.name);
    // HTML card header links: <a href="https://github.com/IamSRC12/<repo>/releases/latest">...</a>
    const htmlPattern = new RegExp(
      `(<a href="https://github\\.com/${OWNER}/${repoRe}/releases/latest">)([^<]+)(</a>)`,
      'gi'
    );
    updated = updated.replace(htmlPattern, (_, open, text, close) => {
      if (/^Latest APK \(.+\)$/i.test(text.trim())) {
        return `${open}Latest APK (${r.latestTag})${close}`;
      }
      if (/^v?\d/.test(text.trim())) {
        return `${open}${r.latestTag}${close}`;
      }
      return `${open}${text}${close}`;
    });

    // Markdown table link: [v1.0.0](https://github.com/IamSRC12/<repo>/releases/latest)
    const mdPattern = new RegExp(
      `(\\[)(v?\\d[^\\]]*)(\\]\\(https://github\\.com/${OWNER}/${repoRe}/releases/latest\\))`,
      'gi'
    );
    updated = updated.replace(mdPattern, `$1${r.latestTag}$3`);
  }
  return updated;
}

async function main() {
  console.log(`Syncing profile README for @${OWNER}${DRY_RUN ? ' (dry-run)' : ''}...`);

  const allRepos = await ghFetchPaginated(
    `${API_BASE}/users/${OWNER}/repos?type=public&per_page=100&sort=pushed`
  );

  // Strict public-only guard — never leak private, archived, forked, or meta repos.
  const publicRepos = allRepos.filter(
    (r) =>
      r.private === false &&
      r.archived === false &&
      r.fork === false &&
      !EXCLUDED_REPOS.has(r.name)
  );

  console.log(`Fetched ${allRepos.length} public repos; ${publicRepos.length} active project repos selected.`);

  const rows = [];
  for (const repo of publicRepos) {
    rows.push(await fetchRepoRow(repo));
  }
  const ordered = sortRows(rows);

  const readme = fs.readFileSync(README_PATH, 'utf8');
  const startIdx = readme.indexOf(START_MARKER);
  const endIdx = readme.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Missing or invalid ${START_MARKER} / ${END_MARKER} markers in README.md`);
  }

  const newTable = renderTableBody(ordered);
  const existing = extractExistingTableAndDate(readme);
  const today = new Date().toISOString().slice(0, 10);
  const tableUnchanged = existing.table === newTable;
  const syncedDate = tableUnchanged && existing.date ? existing.date : today;

  const newBlock = `${START_MARKER}
${newTable}

<sub>Synced every Saturday at 12:00 UTC (5:30 PM IST) &middot; Last updated ${syncedDate} &middot; Public repositories only</sub>
${END_MARKER}`;

  const eol = readme.includes('\r\n') ? '\r\n' : '\n';
  let nextReadme =
    readme.slice(0, startIdx) +
    newBlock.replace(/\r?\n/g, eol) +
    readme.slice(endIdx + END_MARKER.length);
  nextReadme = syncInlineVersions(nextReadme, ordered);

  const changed = nextReadme !== readme;
  console.log(`\nGenerated block:\n\n${newBlock}\n`);
  console.log(`tableUnchanged=${tableUnchanged} | readmeChanged=${changed}`);

  if (DRY_RUN) {
    console.log('Dry-run mode: no files written.');
    return;
  }

  if (!changed) {
    console.log('No changes detected — skipping write for clean commit history.');
    return;
  }

  fs.writeFileSync(README_PATH, nextReadme, 'utf8');
  console.log('Updated README.md');
}

main().catch((err) => {
  if (err instanceof RateLimitError) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
