#!/usr/bin/env node
// Resumable, Wikimedia-rate-limit-friendly public-source fetcher for:
// - Better Call Saul (all 6 seasons, 63 episodes)
// - Breaking Bad (16 Saul-centric episodes)
// - Core & supporting characters (standalone pages + Breaking Bad franchise character list)
// - ZhWiki zh-cn overviews
//
// Uses batched MediaWiki `prop=revisions` queries (up to 12 titles per request) so the entire
// corpus downloads in ~10 polite HTTP requests instead of ~95 individual calls.
// Writes cached JSON under .local/rag/raw/ (gitignored).

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_RAW_DIR = join(ROOT, '.local', 'rag', 'raw');
const ALIASES_PATH = join(ROOT, 'knowledge-seed', 'bcs-aliases.json');
const USER_AGENT =
  'saul-goodman-agent/0.1 (https://github.com/hengw-hh/saul-goodman-agent; local personal RAG pipeline)';
const BATCH_SIZE = 12;
const REQUEST_DELAY_MS = 650;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function slugify(input) {
  return String(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function fetchJson(url, { fetchImpl = globalThis.fetch, timeoutMs = 25_000, retries = 4 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 200)}`);
        if (res.status === 429 || res.status >= 500) {
          lastErr = err;
          const retryAfterSec = Number(res.headers.get('retry-after'));
          const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 30_000)
            : 1500 * (attempt + 1);
          await sleep(waitMs);
          continue;
        }
        throw err;
      }
      return await res.json();
    } catch (error) {
      clearTimeout(timer);
      lastErr = error;
      if (attempt + 1 < retries) await sleep(1500 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** Parse `| Title = [[Wiki Title|Display]]` links from a Better Call Saul season wikitext page. */
export function parseEpisodeLinksFromSeasonWikitext(wikitext, seasonNumber) {
  const results = [];
  const regex = /\|\s*Title\s*=\s*\[\[([^|\]]+)(?:\|([^\]]+))?\]\]/gu;
  let match;
  let idx = 0;
  while ((match = regex.exec(wikitext)) !== null) {
    idx += 1;
    const wikiTitle = match[1].trim();
    const displayTitle = (match[2] ?? match[1]).trim();
    const code = `S${String(seasonNumber).padStart(2, '0')}E${String(idx).padStart(2, '0')}`;
    results.push({ season: seasonNumber, episode: idx, code, wikiTitle, displayTitle });
  }
  return results;
}

/**
 * Fetch up to BATCH_SIZE Wikipedia pages in one HTTP request via `prop=revisions`.
 * Resolves `normalized` & `redirects` chains so callers can look up by requested title.
 */
async function fetchWikiRevisionsBatch(lang, titles, { fetchImpl, variant } = {}) {
  if (titles.length === 0) return new Map();
  const params = new URLSearchParams({
    action: 'query',
    titles: titles.join('|'),
    prop: 'revisions',
    rvprop: 'content',
    rvslots: 'main',
    redirects: '1',
    format: 'json',
    formatversion: '2',
  });
  if (variant) params.set('variant', variant);
  const url = `https://${lang}.wikipedia.org/w/api.php?${params.toString()}`;
  const data = await fetchJson(url, { fetchImpl });

  const normalizedMap = new Map();
  for (const n of data?.query?.normalized ?? []) normalizedMap.set(n.from, n.to);
  const redirectMap = new Map();
  for (const r of data?.query?.redirects ?? []) redirectMap.set(r.from, r.to);

  const pageByTitle = new Map();
  for (const page of data?.query?.pages ?? []) {
    pageByTitle.set(page.title, page);
  }

  const out = new Map();
  for (const requestedTitle of titles) {
    let cur = normalizedMap.get(requestedTitle) ?? requestedTitle;
    const seen = new Set();
    while (redirectMap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = redirectMap.get(cur);
    }
    const page = pageByTitle.get(cur);
    const wikitext = page?.revisions?.[0]?.slots?.main?.content ?? '';
    if (!page || page.missing || !wikitext) {
      out.set(requestedTitle, { ok: false, requestedTitle, title: page?.title ?? cur, wikitext: '' });
    } else {
      out.set(requestedTitle, {
        ok: true,
        requestedTitle,
        pageId: page.pageid,
        title: page.title,
        wikitext,
        fetchedAt: new Date().toISOString(),
      });
    }
  }
  return out;
}

async function fetchBatchCached({ lang, items, rawDir, force, delayMs, fetchImpl, variant, stats }) {
  const pending = [];
  for (const item of items) {
    const fullPath = join(rawDir, item.relPath);
    if (!force && (await exists(fullPath))) {
      const cached = JSON.parse(await readFile(fullPath, 'utf8'));
      if (cached?.ok && (cached.wikitext || cached.extract)) {
        stats.cached += 1;
        continue;
      }
    }
    pending.push(item);
  }

  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    const slice = pending.slice(i, i + BATCH_SIZE);
    const titles = slice.map((s) => s.wikiTitle);
    const map = await fetchWikiRevisionsBatch(lang, titles, { fetchImpl, variant });
    for (const item of slice) {
      const record = map.get(item.wikiTitle) ?? { ok: false, requestedTitle: item.wikiTitle, title: item.wikiTitle, wikitext: '' };
      await writeJson(join(rawDir, item.relPath), record);
      stats.fetched += 1;
      if (!record.ok) stats.missing.push(`${item.label ?? item.wikiTitle}`);
    }
    if (delayMs > 0 && i + BATCH_SIZE < pending.length) await sleep(delayMs);
  }
}

export async function runFetch({
  rawDir = DEFAULT_RAW_DIR,
  aliasesPath = ALIASES_PATH,
  force = false,
  delayMs = REQUEST_DELAY_MS,
  fetchImpl = globalThis.fetch,
  log = console.log,
} = {}) {
  const manifest = JSON.parse(await readFile(aliasesPath, 'utf8'));
  const stats = { fetched: 0, cached: 0, missing: [] };

  // 1. TVMaze authoritative 63-episode checklist.
  const tvmazePath = join(rawDir, 'tvmaze-episodes.json');
  let tvmaze;
  if (!force && (await exists(tvmazePath))) {
    tvmaze = JSON.parse(await readFile(tvmazePath, 'utf8'));
    stats.cached += 1;
  } else {
    const res = await fetchJson('https://api.tvmaze.com/singlesearch/shows?q=better+call+saul&embed=episodes', {
      fetchImpl,
    });
    const episodes = (res?._embedded?.episodes ?? []).map((ep) => ({
      season: ep.season,
      episode: ep.number,
      code: `S${String(ep.season).padStart(2, '0')}E${String(ep.number).padStart(2, '0')}`,
      name: ep.name,
      airdate: ep.airdate,
      summary: String(ep.summary ?? '').replace(/<[^>]+>/gu, '').trim(),
    }));
    tvmaze = { show: res?.name ?? 'Better Call Saul', count: episodes.length, episodes, fetchedAt: new Date().toISOString() };
    await writeJson(tvmazePath, tvmaze);
    stats.fetched += 1;
  }
  log(`[fetch] TVMaze checklist: ${tvmaze.count} episodes`);

  // 2. EnWiki season 1..6 wikitext (single batched request!) -> resolve all 63 episode wiki titles.
  const linksPath = join(rawDir, 'enwiki-season-links.json');
  let bcsEpisodeLinks;
  if (!force && (await exists(linksPath))) {
    bcsEpisodeLinks = JSON.parse(await readFile(linksPath, 'utf8'));
    stats.cached += 1;
  } else {
    const seasonTitles = [1, 2, 3, 4, 5, 6].map((s) => `Better_Call_Saul_season_${s}`);
    const seasonMap = await fetchWikiRevisionsBatch('en', seasonTitles, { fetchImpl });
    const all = [];
    for (let s = 1; s <= 6; s += 1) {
      const rec = seasonMap.get(`Better_Call_Saul_season_${s}`);
      all.push(...parseEpisodeLinksFromSeasonWikitext(rec?.wikitext ?? '', s));
    }
    bcsEpisodeLinks = { count: all.length, episodes: all, fetchedAt: new Date().toISOString() };
    await writeJson(linksPath, bcsEpisodeLinks);
    stats.fetched += 1;
    if (delayMs > 0) await sleep(delayMs);
  }
  log(`[fetch] EnWiki BCS episode links resolved: ${bcsEpisodeLinks.count}`);

  // 3. Batch-fetch all 63 BCS episodes.
  await fetchBatchCached({
    lang: 'en',
    rawDir,
    force,
    delayMs,
    fetchImpl,
    stats,
    items: bcsEpisodeLinks.episodes.map((ep) => ({
      wikiTitle: ep.wikiTitle,
      relPath: join('enwiki-bcs-episodes', `${ep.code}-${slugify(ep.displayTitle)}.json`),
      label: `BCS ${ep.code}: ${ep.wikiTitle}`,
    })),
  });
  log(`[fetch] EnWiki BCS episodes done (${bcsEpisodeLinks.episodes.length})`);

  // 4. Batch-fetch Breaking Bad Saul-centric episodes.
  const bbEpisodes = manifest.breakingBadSaulEpisodes ?? [];
  await fetchBatchCached({
    lang: 'en',
    rawDir,
    force,
    delayMs,
    fetchImpl,
    stats,
    items: bbEpisodes.map((ep) => ({
      wikiTitle: ep.wikiTitle,
      relPath: join('enwiki-bb-episodes', `${ep.code}-${slugify(ep.wikiTitle)}.json`),
      label: `BB ${ep.code}: ${ep.wikiTitle}`,
    })),
  });
  log(`[fetch] EnWiki Breaking Bad Saul episodes done (${bbEpisodes.length})`);

  // 5. Batch-fetch standalone character articles.
  const chars = manifest.standaloneCharacters ?? [];
  await fetchBatchCached({
    lang: 'en',
    rawDir,
    force,
    delayMs,
    fetchImpl,
    stats,
    items: chars.map((ch) => ({
      wikiTitle: ch.wikiTitle,
      relPath: join('enwiki-characters', `${slugify(ch.wikiTitle)}.json`),
      label: `Char: ${ch.wikiTitle}`,
    })),
  });
  log(`[fetch] EnWiki standalone characters done (${chars.length})`);

  // 6. Fetch Breaking Bad franchise character list once for secondary characters.
  await fetchBatchCached({
    lang: 'en',
    rawDir,
    force,
    delayMs,
    fetchImpl,
    stats,
    items: [
      {
        wikiTitle: 'List of characters in the Breaking Bad franchise',
        relPath: 'enwiki-franchise-characters.json',
        label: 'Franchise character list',
      },
    ],
  });
  log(`[fetch] EnWiki franchise character list done`);

  // 7. Batch-fetch ZhWiki zh-cn overviews.
  await fetchBatchCached({
    lang: 'zh',
    rawDir,
    force,
    delayMs,
    fetchImpl,
    variant: 'zh-cn',
    stats,
    items: ['絕命律師', '薩爾·古德曼'].map((zhTitle) => ({
      wikiTitle: zhTitle,
      relPath: join('zhwiki', `${encodeURIComponent(zhTitle)}.json`),
      label: `ZhWiki: ${zhTitle}`,
    })),
  });
  log(`[fetch] ZhWiki zh-cn overviews done`);

  log(`[fetch] Complete: fetched=${stats.fetched}, cached=${stats.cached}, missing=${stats.missing.length}`);
  if (stats.missing.length > 0) log(`[fetch] Missing items:\n - ${stats.missing.join('\n - ')}`);
  return stats;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const force = process.argv.includes('--force');
  await runFetch({ force });
}
