#!/usr/bin/env node
// Stage A deterministic cleaner:
// - Strict in-universe section whitelist (strips Production / Reception / Awards / Cast noise)
// - Covers all 63 BCS episodes + curated Breaking Bad Saul episodes + core & secondary characters + custom local cards
// - Semantic paragraph chunking with 1-sentence overlap
// - Bilingual alias header injection for strong Chinese -> English hybrid recall
// Outputs: .local/rag/clean/canon-chunks.jsonl & .local/rag/clean/clean-report.json

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_RAW_DIR = join(ROOT, '.local', 'rag', 'raw');
const DEFAULT_CLEAN_DIR = join(ROOT, '.local', 'rag', 'clean');
const DEFAULT_CUSTOM_DIR = join(ROOT, '.local', 'rag', 'custom');
const ALIASES_PATH = join(ROOT, 'knowledge-seed', 'bcs-aliases.json');
const ICONIC_SCENES_PATH = join(ROOT, 'knowledge-seed', 'saul-iconic-scenes.json');

const OUT_OF_UNIVERSE_HEADINGS =
  /^(production|development|writing|filming|casting|reception|viewership|ratings|critical response|accolades|awards|cultural impact|concept and creation|characterization|merchandising|references|external links|see also|notes|bibliography|further reading|home media|release|broadcast|music|soundtrack|spin-offs?)$/iu;

const EPISODE_ALLOW_HEADINGS = /^(plot|synopsis|story)$/iu;

const CHARACTER_ALLOW_HEADINGS =
  /^(biography|character biography|background|better call saul|breaking bad|el camino|post-breaking bad|storyline|personality|season \d+|part \d+)$/iu;

const FOURTH_WALL_LEAK_PATTERN =
  /\b(rotten tomatoes|metacritic|emmy award|primetime emmy|nielsen|viewership|million viewers|portrayed by|written by|directed by|showrunner|vince gilligan|peter gould|bob odenkirk|rhea seehorn|amc network)\b/iu;

/** Convert raw MediaWiki wikitext to clean plain text while preserving `== Heading ==` markers. */
export function wikitextToPlainText(wikitext) {
  let text = String(wikitext ?? '');
  if (!text) return '';

  // Remove HTML comments, <ref>...</ref>, <ref .../>, and MediaWiki tables {| ... |}.
  text = text
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<ref\b[^>]*\/>/giu, '')
    .replace(/<ref\b[^>]*>[\s\S]*?<\/ref>/giu, '');

  // Strip wiki tables iteratively (innermost first).
  for (let i = 0; i < 6; i += 1) {
    const next = text.replace(/\{\|[\s\S]*?\|\}/gu, '');
    if (next === text) break;
    text = next;
  }

  // Common inline typographic templates before stripping generic templates.
  text = text
    .replace(/\{\{'\}\}/giu, "'")
    .replace(/\{\{(?:ndash|snd)\}\}/giu, '–')
    .replace(/\{\{mdash\}\}/giu, '—')
    .replace(/\{\{nowrap\|([^{}]+)\}\}/giu, '$1')
    .replace(/\{\{lang\|[^|{}]+\|([^{}]+)\}\}/giu, '$1');

  // Iteratively strip innermost {{...}} templates (infoboxes, cite templates, main/see-also, etc.).
  for (let i = 0; i < 12; i += 1) {
    const next = text.replace(/\{\{[^{}]*\}\}/gu, '');
    if (next === text) break;
    text = next;
  }

  // Remove File/Image/Category links (handles simple nested captions).
  for (let i = 0; i < 4; i += 1) {
    const next = text.replace(/\[\[(?:File|Image|Category):[^[\]]*(?:\[\[[^[\]]*\]\][^[\]]*)*\]\]/giu, '');
    if (next === text) break;
    text = next;
  }

  // Replace internal wikilinks: [[Target|Display]] -> Display, [[Target]] -> Target.
  text = text
    .replace(/\[\[[^|\]]+\|([^\]]+)\]\]/gu, '$1')
    .replace(/\[\[([^\]]+)\]\]/gu, '$1');

  // Replace external links: [https://... Label] -> Label, [https://...] -> ''.
  text = text
    .replace(/\[https?:\/\/[^\s\]]+\s+([^\]]+)\]/giu, '$1')
    .replace(/\[https?:\/\/[^\s\]]+\]/giu, '');

  // Strip bold/italic quotes, HTML tags, and decode common entities.
  text = text
    .replace(/'{2,5}/gu, '')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/?[^>]+>/gu, '')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&ndash;/giu, '–')
    .replace(/&mdash;/giu, '—')
    .replace(/^[ \t]*[*#:]+[ \t]*/gmu, '')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  return text;
}

function getRawPlainText(raw) {
  if (raw?.extract) return raw.extract;
  if (raw?.wikitext) return wikitextToPlainText(raw.wikitext);
  return '';
}

/** Parse Wikipedia plain-text extract into hierarchical heading sections. */
export function parseWikiSections(extractText) {
  const lines = String(extractText ?? '').split(/\r?\n/u);
  const sections = [];
  let current = { level: 1, title: 'Lead', path: ['Lead'], lines: [] };
  const stack = [];

  for (const line of lines) {
    const m = line.match(/^(={2,5})\s*(.+?)\s*\1\s*$/u);
    if (m) {
      sections.push({
        level: current.level,
        title: current.title,
        path: [...current.path],
        text: current.lines.join('\n').trim(),
      });
      const level = m[1].length;
      const title = m[2].replace(/<[^>]+>/gu, '').trim();
      while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title });
      current = {
        level,
        title,
        path: stack.map((s) => s.title),
        lines: [],
      };
    } else {
      current.lines.push(line);
    }
  }
  sections.push({
    level: current.level,
    title: current.title,
    path: [...current.path],
    text: current.lines.join('\n').trim(),
  });
  return sections.filter((s) => s.text.length > 0);
}

/** Clean citations, markup artifacts, and normalize spacing. */
export function sanitizeWikiText(raw) {
  return String(raw ?? '')
    .replace(/\[\d+\]/gu, '')
    .replace(/\[[a-z]\]/gu, '')
    .replace(/\[citation needed\]/giu, '')
    .replace(/\(\s*(?:played|portrayed|voiced)\s+by\s+[^)]+\)/giu, '')
    .replace(/\u00a0/gu, ' ')
    .replace(/ {2,}/gu, ' ')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/** Remove occasional out-of-universe sentences (e.g. "portrayed by ...") inside biography lead paragraphs. */
export function stripFourthWallSentences(text) {
  const paragraphs = text.split(/\n{2,}/u);
  const cleaned = [];
  for (const para of paragraphs) {
    const sentences = para.split(/(?<=[.!?])\s+/u);
    const kept = sentences.filter((s) => !FOURTH_WALL_LEAK_PATTERN.test(s));
    const joined = kept.join(' ').trim();
    if (joined) cleaned.push(joined);
  }
  return cleaned.join('\n\n').trim();
}

export function classifyBcsEra(season, episode) {
  if (season <= 2) return 'jimmy_early';
  if (season <= 4) return 'transition';
  if (season === 5 || (season === 6 && episode <= 9)) return 'saul_peak';
  return 'gene_omaha';
}

function eraLabel(era) {
  const labels = {
    jimmy_early: '吉米早期(S1-S2)',
    transition: '转型裂变期(S3-S4)',
    saul_peak: '索尔巅峰期(S5-S6上)',
    gene_omaha: '吉恩逃亡结局(S6下)',
    breaking_bad: '绝命毒师时期(BB)',
    character_profile: '核心人物档案',
    custom: '自定义卷宗',
  };
  return labels[era] ?? era;
}

/** Split text into semantic chunks by paragraphs with optional 1-sentence overlap. */
export function semanticChunkText(text, { minChars = 450, targetChars = 1600, maxChars = 2200 } = {}) {
  const paragraphs = text
    .split(/\n{2,}/u)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return [];
  if (text.length <= maxChars) return [text.trim()];

  const chunks = [];
  let buffer = [];
  let bufferLen = 0;

  const flush = () => {
    if (buffer.length === 0) return;
    chunks.push(buffer.join('\n\n').trim());
    // Keep last sentence of the previous chunk as 1-sentence overlap if chunk is substantial.
    const lastPara = buffer[buffer.length - 1];
    const sentences = lastPara.split(/(?<=[.!?。！？])\s+/u).filter(Boolean);
    const overlap = sentences.length > 1 ? sentences[sentences.length - 1] : '';
    buffer = overlap && overlap.length <= 260 ? [overlap] : [];
    bufferLen = buffer.reduce((sum, p) => sum + p.length, 0);
  };

  for (const para of paragraphs) {
    if (para.length > maxChars) {
      if (bufferLen >= minChars) flush();
      const sentences = para.split(/(?<=[.!?。！？])\s+/u).filter(Boolean);
      let piece = '';
      for (const s of sentences) {
        if (piece.length + s.length + 1 > targetChars && piece.length >= minChars) {
          chunks.push(piece.trim());
          piece = s;
        } else {
          piece = piece ? `${piece} ${s}` : s;
        }
      }
      if (piece.trim()) {
        buffer.push(piece.trim());
        bufferLen += piece.trim().length;
      }
      continue;
    }

    if (bufferLen > 0 && bufferLen + para.length + 2 > targetChars && bufferLen >= minChars) {
      flush();
    }
    buffer.push(para);
    bufferLen += para.length + 2;
  }

  if (buffer.length > 0) {
    const tail = buffer.join('\n\n').trim();
    // Avoid emitting a tiny overlap-only tail chunk.
    if (chunks.length > 0 && tail.length < minChars / 2 && chunks[chunks.length - 1].endsWith(tail)) {
      // Skip duplicate overlap tail
    } else if (chunks.length > 0 && tail.length < 220) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n\n${tail}`;
    } else {
      chunks.push(tail);
    }
  }
  return chunks;
}

/** Detect mentioned entities from bilingual alias glossary. */
export function matchAliases(text, aliases) {
  const found = [];
  for (const entry of aliases) {
    const matched = entry.terms.some((term) => {
      if (/^[A-Za-z0-9\s.'$-]+$/u.test(term)) {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        return new RegExp(`\\b${escaped}\\b`, 'iu').test(text);
      }
      return text.includes(term);
    });
    if (matched) found.push(entry);
  }
  return found;
}

function buildContextualHeader({ showLabel, title, zhTitle, era, aliasMatches }) {
  const titlePart = zhTitle ? `${title} (${zhTitle})` : title;
  const entities = aliasMatches
    .slice(0, 8)
    .map((a) => `${a.canonical}(${a.zh})`)
    .join(', ');
  const parts = [showLabel, titlePart, `阶段: ${eraLabel(era)}`];
  if (entities) parts.push(`关联: ${entities}`);
  return `[${parts.join(' | ')}]`;
}

function extractEpisodePlot(extractText) {
  const sections = parseWikiSections(extractText);
  const kept = sections.filter((s) => {
    const top = s.path[0] ?? '';
    return EPISODE_ALLOW_HEADINGS.test(top) && !s.path.some((p) => OUT_OF_UNIVERSE_HEADINGS.test(p));
  });
  return stripFourthWallSentences(sanitizeWikiText(kept.map((s) => s.text).join('\n\n')));
}

function extractCharacterBio(extractText) {
  const sections = parseWikiSections(extractText);
  const kept = sections.filter((s) => {
    if (s.path.some((p) => OUT_OF_UNIVERSE_HEADINGS.test(p))) return false;
    return s.path.some((p) => CHARACTER_ALLOW_HEADINGS.test(p));
  });
  return kept
    .map((s) => ({
      sectionPath: s.path.join(' > '),
      text: stripFourthWallSentences(sanitizeWikiText(s.text)),
    }))
    .filter((s) => s.text.length >= 80);
}

function normalizeFold(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .trim();
}

/** Extract only the specific character subsection from the 300KB Breaking Bad franchise character list. */
export function extractFranchiseCharacterSection(extractText, characterHeading) {
  const sections = parseWikiSections(extractText);
  const targetLower = normalizeFold(characterHeading);
  const matched = sections.filter(
    (s) =>
      s.path.some((p) => normalizeFold(p) === targetLower) &&
      !s.path.some((p) => OUT_OF_UNIVERSE_HEADINGS.test(p)),
  );
  return stripFourthWallSentences(sanitizeWikiText(matched.map((s) => s.text).join('\n\n')));
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function slugify(input) {
  return String(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
}

/** Load optional user-provided custom cards from `.local/rag/custom/` (.md or .jsonl). */
async function loadCustomCards(customDir, aliases) {
  if (!(await exists(customDir))) return [];
  const entries = await readdir(customDir);
  const chunks = [];
  for (const name of entries.sort()) {
    const full = join(customDir, name);
    const ext = extname(name).toLowerCase();
    const raw = await readFile(full, 'utf8');
    if (ext === '.jsonl') {
      for (const [idx, line] of raw.split(/\r?\n/u).entries()) {
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        const content = String(obj.content ?? '').trim();
        if (!content) continue;
        chunks.push({
          id: obj.id ?? `canon:custom:${slugify(basename(name, ext))}:${idx + 1}`,
          namespace: obj.namespace ?? 'canon',
          doc_type: obj.doc_type ?? 'custom_card',
          title: obj.title ?? basename(name, ext),
          content,
          metadata: { source: 'custom', file: name, ...(obj.metadata ?? {}) },
        });
      }
    } else if (ext === '.md') {
      const blocks = raw
        .split(/(?=^##\s+)/mu)
        .map((b) => b.trim())
        .filter(Boolean);
      for (const [idx, block] of blocks.entries()) {
        const headingMatch = block.match(/^##\s+(.+)$/mu);
        const title = headingMatch ? headingMatch[1].trim() : `${basename(name, ext)} #${idx + 1}`;
        const matches = matchAliases(block, aliases);
        const header = buildContextualHeader({
          showLabel: 'Saul Custom Note',
          title,
          era: 'custom',
          aliasMatches: matches,
        });
        chunks.push({
          id: `canon:custom:${slugify(basename(name, ext))}:${idx + 1}`,
          namespace: 'canon',
          doc_type: 'custom_card',
          title,
          content: `${header}\n${block}`,
          metadata: {
            source: 'custom',
            file: name,
            era: 'custom',
            characters: matches.map((m) => m.canonical),
          },
        });
      }
    }
  }
  return chunks;
}

/** Load curated iconic Saul scenes pack (original factual summaries + voice delivery cues). */
async function loadIconicScenes(scenesPath, aliases) {
  if (!(await exists(scenesPath))) return [];
  const data = JSON.parse(await readFile(scenesPath, 'utf8'));
  const scenes = Array.isArray(data?.scenes) ? data.scenes : [];
  return scenes.map((scene) => {
    const body = [
      `剧情与名场面：${scene.summary}`,
      scene.deliveryCues ? `索尔演绎节奏提示（style=${scene.recommendedStyle ?? 'default'}）：${scene.deliveryCues}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const triggersText = Array.isArray(scene.triggers) ? scene.triggers.join('、') : '';
    const aliasMatches = matchAliases(`${scene.title} ${triggersText} ${scene.summary}`, aliases);
    const header = buildContextualHeader({
      showLabel: 'Saul Iconic Scene',
      title: `${scene.code ?? ''} ${scene.title}`.trim(),
      zhTitle: triggersText ? `触发词: ${triggersText}` : undefined,
      era: scene.era ?? 'saul_peak',
      aliasMatches,
    });
    return {
      id: scene.id,
      namespace: 'canon',
      doc_type: 'iconic_scene',
      title: scene.title,
      content: `${header}\n${body}`,
      metadata: {
        code: scene.code ?? null,
        era: scene.era ?? 'saul_peak',
        recommendedStyle: scene.recommendedStyle ?? 'default',
        triggers: scene.triggers ?? [],
        characters: aliasMatches.map((a) => a.canonical),
        source: 'knowledge-seed',
      },
    };
  });
}

export async function runClean({
  rawDir = DEFAULT_RAW_DIR,
  cleanDir = DEFAULT_CLEAN_DIR,
  customDir = DEFAULT_CUSTOM_DIR,
  aliasesPath = ALIASES_PATH,
  scenesPath = ICONIC_SCENES_PATH,
  log = console.log,
} = {}) {
  const manifest = JSON.parse(await readFile(aliasesPath, 'utf8'));
  const aliases = manifest.aliases ?? [];

  const tvmaze = JSON.parse(await readFile(join(rawDir, 'tvmaze-episodes.json'), 'utf8'));
  const tvmazeByCode = new Map(tvmaze.episodes.map((e) => [e.code, e]));
  const bcsLinks = JSON.parse(await readFile(join(rawDir, 'enwiki-season-links.json'), 'utf8'));

  const chunks = [];
  const warnings = [];

  // 1. All 63 Better Call Saul episodes.
  let bcsEpisodeCovered = 0;
  for (const ep of bcsLinks.episodes) {
    const file = join(rawDir, 'enwiki-bcs-episodes', `${ep.code}-${slugify(ep.displayTitle)}.json`);
    const tv = tvmazeByCode.get(ep.code);
    let plot = '';
    if (await exists(file)) {
      const raw = JSON.parse(await readFile(file, 'utf8'));
      plot = extractEpisodePlot(getRawPlainText(raw));
    }
    if (!plot && tv?.summary) {
      plot = tv.summary;
      warnings.push(`Fallback to TVMaze summary for ${ep.code} (${ep.displayTitle})`);
    }
    if (!plot) {
      warnings.push(`Missing plot for BCS ${ep.code} (${ep.displayTitle})`);
      continue;
    }
    bcsEpisodeCovered += 1;
    const era = classifyBcsEra(ep.season, ep.episode);
    const parts = semanticChunkText(plot);
    parts.forEach((part, idx) => {
      const aliasMatches = matchAliases(`${ep.displayTitle} ${part}`, aliases);
      const header = buildContextualHeader({
        showLabel: 'Better Call Saul',
        title: `${ep.code} ${ep.displayTitle}`,
        era,
        aliasMatches,
      });
      chunks.push({
        id: `canon:bcs:${ep.code.toLowerCase()}:${String(idx + 1).padStart(2, '0')}`,
        namespace: 'canon',
        doc_type: 'episode_plot',
        title: `BCS ${ep.code} ${ep.displayTitle}`,
        content: `${header}\n${part}`,
        metadata: {
          show: 'better_call_saul',
          season: ep.season,
          episode: ep.episode,
          code: ep.code,
          era,
          airdate: tv?.airdate ?? null,
          chunkIndex: idx + 1,
          chunkTotal: parts.length,
          characters: aliasMatches.map((a) => a.canonical),
          source: 'enwiki',
          sourceTitle: ep.wikiTitle,
          license: 'CC-BY-SA-4.0',
        },
      });
    });
  }

  // 2. Curated Breaking Bad Saul-centric episodes.
  let bbEpisodeCovered = 0;
  for (const ep of manifest.breakingBadSaulEpisodes ?? []) {
    const file = join(rawDir, 'enwiki-bb-episodes', `${ep.code}-${slugify(ep.wikiTitle)}.json`);
    if (!(await exists(file))) {
      warnings.push(`Missing BB file for ${ep.code}`);
      continue;
    }
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const plot = extractEpisodePlot(getRawPlainText(raw));
    if (!plot) {
      warnings.push(`Missing plot section for BB ${ep.code} (${ep.wikiTitle})`);
      continue;
    }
    bbEpisodeCovered += 1;
    const parts = semanticChunkText(plot);
    parts.forEach((part, idx) => {
      const aliasMatches = matchAliases(`${ep.wikiTitle} ${part}`, aliases);
      const header = buildContextualHeader({
        showLabel: 'Breaking Bad',
        title: `${ep.code} ${ep.wikiTitle.replace(/\s*\(Breaking Bad\)$/u, '')}`,
        zhTitle: ep.zhTitle,
        era: 'breaking_bad',
        aliasMatches,
      });
      const shortCode = ep.code.toLowerCase().replace(/^bb-/u, '');
      chunks.push({
        id: `canon:bb:${shortCode}:${String(idx + 1).padStart(2, '0')}`,
        namespace: 'canon',
        doc_type: 'bb_episode_plot',
        title: `${ep.code} ${ep.wikiTitle.replace(/\s*\(Breaking Bad\)$/u, '')}`,
        content: `${header}\n${part}`,
        metadata: {
          show: 'breaking_bad',
          season: ep.season,
          episode: ep.episode,
          code: ep.code,
          zhTitle: ep.zhTitle,
          era: 'breaking_bad',
          chunkIndex: idx + 1,
          chunkTotal: parts.length,
          characters: aliasMatches.map((a) => a.canonical),
          source: 'enwiki',
          sourceTitle: ep.wikiTitle,
          license: 'CC-BY-SA-4.0',
        },
      });
    });
  }

  // 3. Standalone character biographies (BCS + Breaking Bad core cast).
  let standaloneCharCovered = 0;
  for (const ch of manifest.standaloneCharacters ?? []) {
    const file = join(rawDir, 'enwiki-characters', `${slugify(ch.wikiTitle)}.json`);
    if (!(await exists(file))) {
      warnings.push(`Missing character file for ${ch.wikiTitle}`);
      continue;
    }
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const bioSections = extractCharacterBio(getRawPlainText(raw));
    if (bioSections.length === 0) {
      warnings.push(`No biography sections matched for ${ch.wikiTitle}`);
      continue;
    }
    standaloneCharCovered += 1;
    let seq = 0;
    for (const sec of bioSections) {
      const era = /breaking bad/iu.test(sec.sectionPath)
        ? /post-breaking bad/iu.test(sec.sectionPath)
          ? 'gene_omaha'
          : 'breaking_bad'
        : 'character_profile';
      const parts = semanticChunkText(sec.text);
      for (const part of parts) {
        seq += 1;
        const aliasMatches = matchAliases(`${ch.canonical} ${sec.sectionPath} ${part}`, aliases);
        const header = buildContextualHeader({
          showLabel: 'Character Biography',
          title: `${ch.canonical} — ${sec.sectionPath}`,
          zhTitle: ch.zh,
          era,
          aliasMatches,
        });
        chunks.push({
          id: `canon:char:${slugify(ch.wikiTitle)}:${String(seq).padStart(2, '0')}`,
          namespace: 'canon',
          doc_type: 'character_bio',
          title: `${ch.canonical} (${ch.zh}) — ${sec.sectionPath}`,
          content: `${header}\n${part}`,
          metadata: {
            character: ch.canonical,
            zhName: ch.zh,
            role: ch.role,
            section: sec.sectionPath,
            era,
            characters: aliasMatches.map((a) => a.canonical),
            source: 'enwiki',
            sourceTitle: ch.wikiTitle,
            license: 'CC-BY-SA-4.0',
          },
        });
      }
    }
  }

  // 4. Secondary characters from Breaking Bad franchise character list.
  const franchiseFile = join(rawDir, 'enwiki-franchise-characters.json');
  let secondaryCharCovered = 0;
  if (await exists(franchiseFile)) {
    const franchiseRaw = JSON.parse(await readFile(franchiseFile, 'utf8'));
    const franchisePlain = getRawPlainText(franchiseRaw);
    for (const ch of manifest.franchiseListCharacters ?? []) {
      const bioText = extractFranchiseCharacterSection(franchisePlain, ch.heading);
      if (!bioText) {
        warnings.push(`Missing franchise list subsection for ${ch.heading}`);
        continue;
      }
      secondaryCharCovered += 1;
      const parts = semanticChunkText(bioText);
      parts.forEach((part, idx) => {
        const aliasMatches = matchAliases(`${ch.canonical} ${part}`, aliases);
        const header = buildContextualHeader({
          showLabel: 'Character Biography',
          title: ch.canonical,
          zhTitle: ch.zh,
          era: 'character_profile',
          aliasMatches,
        });
        chunks.push({
          id: `canon:char:${slugify(ch.canonical)}:${String(idx + 1).padStart(2, '0')}`,
          namespace: 'canon',
          doc_type: 'character_bio',
          title: `${ch.canonical} (${ch.zh})`,
          content: `${header}\n${part}`,
          metadata: {
            character: ch.canonical,
            zhName: ch.zh,
            role: 'supporting',
            era: 'character_profile',
            characters: aliasMatches.map((a) => a.canonical),
            source: 'enwiki',
            sourceTitle: 'List of characters in the Breaking Bad franchise',
            license: 'CC-BY-SA-4.0',
          },
        });
      });
    }
  }

  // 5. Curated iconic Saul scenes pack (for high-precision iconic scene reenactment + voice style cues).
  const iconicSceneChunks = await loadIconicScenes(scenesPath, aliases);
  chunks.push(...iconicSceneChunks);

  // 6. Optional user-provided custom cards under `.local/rag/custom/`.
  const customChunks = await loadCustomCards(customDir, aliases);
  chunks.push(...customChunks);

  // Quality & hygiene checks.
  const lengths = chunks.map((c) => c.content.length).sort((a, b) => a - b);
  const leakHits = chunks.filter((c) => FOURTH_WALL_LEAK_PATTERN.test(c.content)).map((c) => c.id);
  const byType = {};
  for (const c of chunks) byType[c.doc_type] = (byType[c.doc_type] ?? 0) + 1;

  const report = {
    generatedAt: new Date().toISOString(),
    bcsEpisodesExpected: 63,
    bcsEpisodesCovered: bcsEpisodeCovered,
    bbEpisodesCovered: bbEpisodeCovered,
    standaloneCharactersCovered: standaloneCharCovered,
    secondaryCharactersCovered: secondaryCharCovered,
    iconicScenesLoaded: iconicSceneChunks.length,
    customCardsLoaded: customChunks.length,
    totalChunks: chunks.length,
    chunksByType: byType,
    charLengthStats: {
      min: lengths[0] ?? 0,
      median: lengths[Math.floor(lengths.length / 2)] ?? 0,
      p95: lengths[Math.floor(lengths.length * 0.95)] ?? 0,
      max: lengths[lengths.length - 1] ?? 0,
    },
    fourthWallLeakCount: leakHits.length,
    fourthWallLeakSample: leakHits.slice(0, 10),
    warnings,
  };

  await mkdir(cleanDir, { recursive: true });
  const jsonlPath = join(cleanDir, 'canon-chunks.jsonl');
  const reportPath = join(cleanDir, 'clean-report.json');
  await writeFile(jsonlPath, `${chunks.map((c) => JSON.stringify(c)).join('\n')}\n`, 'utf8');
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  log(`[clean] Wrote ${chunks.length} chunks -> ${jsonlPath}`);
  log(
    `[clean] Coverage: BCS=${bcsEpisodeCovered}/63, BB=${bbEpisodeCovered}/${manifest.breakingBadSaulEpisodes.length}, ` +
      `CoreChars=${standaloneCharCovered}/${manifest.standaloneCharacters.length}, SupportingChars=${secondaryCharCovered}/${manifest.franchiseListCharacters.length}, Custom=${customChunks.length}`,
  );
  log(
    `[clean] Lengths(chars): min=${report.charLengthStats.min}, median=${report.charLengthStats.median}, p95=${report.charLengthStats.p95}, max=${report.charLengthStats.max}, fourthWallLeaks=${report.fourthWallLeakCount}`,
  );
  if (warnings.length > 0) log(`[clean] Warnings (${warnings.length}):\n - ${warnings.join('\n - ')}`);
  return { chunks, report, jsonlPath, reportPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runClean();
}
