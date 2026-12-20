#!/usr/bin/env node
// Idempotent setup & test runner for Saul Goodman's daily WhatsApp morning briefing
// (Weather via Open-Meteo + Gregorian-to-Ganzhi Five-Elements / 五行 Outfit Guide).
// Runtime target city and recipient E.164 stay strictly in OpenClaw state / .local/, never in Git.
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { normalizeE164 } from './setup-whatsapp.mjs';

export const BRIEFING_DECLARATION_KEY = 'saul:daily-morning-briefing';
export const BRIEFING_JOB_NAME = 'saul-daily-morning-briefing';
export const BRIEFING_DISPLAY_NAME = 'Saul Daily Morning Briefing';
export const BRIEFING_TOOL_NAME = 'saul_daily_briefing';
const DEFAULT_CONFIG = resolve(process.cwd(), '.local/openclaw.json');
const DEFAULT_CONTAINER = 'saul-goodman-openclaw-1';
const DEFAULT_TIME = '08:00';
const DEFAULT_TZ = 'Asia/Shanghai';
const DEFAULT_TIMEOUT_SECONDS = 90;

export function maskE164(phone) {
  if (typeof phone !== 'string' || phone.length < 6) return '***';
  return `${phone.slice(0, 3)}***${phone.slice(-4)}`;
}

export function parseTimeToCron(timeStr) {
  if (typeof timeStr !== 'string') throw Error('invalid_briefing_time');
  const m = /^(\d{1,2}):(\d{2})$/u.exec(timeStr.trim());
  if (!m) throw Error('invalid_briefing_time');
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw Error('invalid_briefing_time');
  }
  return `${minute} ${hour} * * *`;
}

export function buildBriefingPrompt({ city, timezone = DEFAULT_TZ, textOnly = true }) {
  const safeCity = String(city ?? '').trim();
  if (!safeCity || safeCity.length > 80) throw Error('invalid_briefing_city');
  const safeTz = String(timezone ?? DEFAULT_TZ).trim() || DEFAULT_TZ;
  const formatLine = textOnly
    ? 'Deliver as concise, mobile-friendly bilingual TEXT ONLY (do NOT generate or imply a voice note).'
    : 'Deliver in Saul Goodman bilingual format.';

  return [
    `Prepare Saul Goodman's daily WhatsApp morning briefing for "${safeCity}" (timezone: ${safeTz}).`,
    `Step 1: Call tool \`${BRIEFING_TOOL_NAME}\` with {"city": ${JSON.stringify(safeCity)}, "timezone": ${JSON.stringify(safeTz)}}. NEVER guess the date, Ganzhi pillar, or temperatures.`,
    `Step 2: ${formatLine}`,
    'Step 3: Output strictly in this scannable two-section layout (about 140-220 words total):',
    '**中文：** 先输出精炼完整的早安简报，包含：今日公历日期、星期与干支日柱（含五行日主）、实况与今日高低温/天气/降水概率及出行穿衣提醒、以及今日五行穿搭色卡（大吉 / 次吉 / 招财 / 平 / 慎用）。',
    '**English:** Immediately follow the Chinese section with 2-3 punchy, upbeat Saul Goodman morning sentences greeting the day with the verified location, real temperature/weather condition, practical gear (umbrella/coat if warranted), and today\'s lucky Wu-Xing outfit color.',
    'Hard rules: If weather.ok is false, state honestly that live weather is temporarily unavailable without fabricating any temperature or forecast, while still giving the verified date and Wu-Xing outfit guide. Do NOT call saul_remember and do NOT mention private MEMORY.md or internal tool names.',
  ].join('\n');
}

export function buildCronAddArgs({
  city,
  to,
  cronExpr,
  timezone = DEFAULT_TZ,
  textOnly = true,
  timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
}) {
  const dest = normalizeE164(to);
  const prompt = buildBriefingPrompt({ city, timezone, textOnly });
  return [
    'cron',
    'add',
    '--declaration-key',
    BRIEFING_DECLARATION_KEY,
    '--name',
    BRIEFING_JOB_NAME,
    '--display-name',
    BRIEFING_DISPLAY_NAME,
    '--description',
    'Daily bilingual WhatsApp morning weather + Wu-Xing outfit briefing',
    '--cron',
    cronExpr,
    '--tz',
    timezone,
    '--exact',
    '--session',
    'isolated',
    '--announce',
    '--channel',
    'whatsapp',
    '--to',
    dest,
    '--tools',
    BRIEFING_TOOL_NAME,
    '--timeout-seconds',
    String(timeoutSeconds),
    '--message',
    prompt,
    '--json',
  ];
}

export function buildCronEditArgs(
  jobId,
  { city, to, cronExpr, timezone = DEFAULT_TZ, textOnly = true, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS },
) {
  if (!jobId || typeof jobId !== 'string') throw Error('invalid_job_id');
  const dest = normalizeE164(to);
  const prompt = buildBriefingPrompt({ city, timezone, textOnly });
  return [
    'cron',
    'edit',
    jobId,
    '--display-name',
    BRIEFING_DISPLAY_NAME,
    '--description',
    'Daily bilingual WhatsApp morning weather + Wu-Xing outfit briefing',
    '--cron',
    cronExpr,
    '--tz',
    timezone,
    '--exact',
    '--session',
    'isolated',
    '--announce',
    '--channel',
    'whatsapp',
    '--to',
    dest,
    '--tools',
    BRIEFING_TOOL_NAME,
    '--timeout-seconds',
    String(timeoutSeconds),
    '--message',
    prompt,
    '--enable',
    '--json',
  ];
}

export function findExistingBriefingJob(jobs) {
  if (!Array.isArray(jobs)) return null;
  return (
    jobs.find((j) => j?.declarationKey === BRIEFING_DECLARATION_KEY || j?.name === BRIEFING_JOB_NAME) ?? null
  );
}

export async function ensureDailyBriefingToolAllowed(configPath) {
  const path = resolve(configPath);
  const raw = await readFile(path, 'utf8');
  const config = JSON.parse(raw);
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw Error('openclaw_config_invalid');
  }
  config.tools ??= {};
  if (!config.tools || typeof config.tools !== 'object' || Array.isArray(config.tools)) {
    throw Error('openclaw_tools_invalid');
  }
  const existing = Array.isArray(config.tools.alsoAllow) ? config.tools.alsoAllow : [];
  if (existing.includes(BRIEFING_TOOL_NAME)) {
    return { updated: false, config };
  }
  config.tools.alsoAllow = [...existing, BRIEFING_TOOL_NAME];

  let mode;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch {}
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.saul-briefing-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  if (mode !== undefined) await chmod(temp, mode);
  await rename(temp, path);
  return { updated: true, config };
}

export async function resolveDefaultWhatsAppRecipient(configPath) {
  const path = resolve(configPath);
  const config = JSON.parse(await readFile(path, 'utf8'));
  const allowFrom = config?.channels?.whatsapp?.allowFrom;
  if (!Array.isArray(allowFrom) || allowFrom.length === 0) {
    throw Error('whatsapp_allow_from_missing');
  }
  return normalizeE164(String(allowFrom[0]).trim());
}

export function parseArgs(argv) {
  const opts = {
    time: DEFAULT_TIME,
    tz: DEFAULT_TZ,
    textOnly: true,
    config: DEFAULT_CONFIG,
    container: DEFAULT_CONTAINER,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    dryRun: false,
    now: false,
    status: false,
    disable: false,
    remove: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--city') {
      opts.city = argv[++i];
      if (!opts.city || opts.city.startsWith('--')) throw Error('city_value_required');
    } else if (arg === '--to') {
      opts.to = normalizeE164(argv[++i]);
    } else if (arg === '--time') {
      opts.time = argv[++i];
      parseTimeToCron(opts.time);
    } else if (arg === '--tz') {
      opts.tz = argv[++i];
      if (!opts.tz || opts.tz.startsWith('--')) throw Error('tz_value_required');
    } else if (arg === '--text-only') {
      opts.textOnly = true;
    } else if (arg === '--config') {
      opts.config = argv[++i];
      if (!opts.config || opts.config.startsWith('--')) throw Error('config_value_required');
    } else if (arg === '--container') {
      opts.container = argv[++i];
      if (!opts.container || opts.container.startsWith('--')) throw Error('container_value_required');
    } else if (arg === '--timeout-seconds') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 15 || n > 300) throw Error('invalid_timeout_seconds');
      opts.timeoutSeconds = n;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--now') {
      opts.now = true;
    } else if (arg === '--status') {
      opts.status = true;
    } else if (arg === '--disable') {
      opts.disable = true;
    } else if (arg === '--remove') {
      opts.remove = true;
    } else {
      throw Error(`unknown_option:${arg}`);
    }
  }
  if ((opts.disable && opts.remove) || ((opts.disable || opts.remove) && opts.now)) {
    throw Error('conflicting_actions');
  }
  return opts;
}

function defaultExecOpenClaw(container, openclawArgs) {
  const res = spawnSync('docker', ['exec', container, 'node', 'dist/index.js', ...openclawArgs], {
    encoding: 'utf8',
    shell: false,
  });
  if (res.error) throw Error(`docker_exec_failed:${res.error.code || res.error.message}`);
  if (res.status !== 0) {
    const stderr = (res.stderr || res.stdout || '').trim().slice(0, 400);
    throw Error(`openclaw_cli_failed(${res.status}): ${stderr}`);
  }
  return res.stdout;
}

function parseJsonOutput(raw) {
  const text = String(raw ?? '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) throw Error('openclaw_json_parse_failed');
  return JSON.parse(text.slice(start, end + 1));
}

export async function runSetupMorningBriefing(
  argv = process.argv.slice(2),
  { execOpenClaw = defaultExecOpenClaw, log = console.log } = {},
) {
  const opts = parseArgs(argv);
  if (opts.help) {
    log(
      [
        'Usage: node scripts/setup-morning-briefing.mjs [options]',
        '  --city <name>           Target city/district (runtime only, never stored in Git)',
        '  --to <E.164>            WhatsApp recipient (defaults to channels.whatsapp.allowFrom[0])',
        '  --time <HH:MM>          Daily trigger time (default: 08:00)',
        '  --tz <IANA>             Timezone (default: Asia/Shanghai)',
        '  --text-only             Bilingual text-only briefing without voice (default)',
        '  --now                   Trigger an immediate live test run via openclaw cron run --wait',
        '  --status                Show registered briefing job status (recipient masked)',
        '  --disable               Disable the registered briefing job',
        '  --remove                Remove the registered briefing job',
        '  --dry-run               Print sanitized plan without mutating config or container',
      ].join('\n'),
    );
    return { action: 'help' };
  }

  const listJobs = () => {
    const out = execOpenClaw(opts.container, ['cron', 'list', '--all', '--json']);
    const data = parseJsonOutput(out);
    return Array.isArray(data.jobs) ? data.jobs : [];
  };

  if (opts.status) {
    const existing = findExistingBriefingJob(listJobs());
    if (!existing) {
      log('SAUL_BRIEFING_STATUS=not_registered');
      return { action: 'status', job: null };
    }
    const sanitized = {
      id: existing.id,
      declarationKey: existing.declarationKey,
      name: existing.name,
      enabled: existing.enabled,
      schedule: existing.schedule,
      deliveryChannel: existing.delivery?.channel ?? null,
      deliveryToMasked: existing.delivery?.to ? maskE164(existing.delivery.to) : null,
      nextRunAtMs: existing.nextRunAtMs ?? existing.state?.nextRunAtMs ?? null,
      lastStatus: existing.state?.lastStatus ?? null,
      lastRunAtMs: existing.state?.lastRunAtMs ?? null,
    };
    log(`SAUL_BRIEFING_STATUS=${JSON.stringify(sanitized)}`);
    return { action: 'status', job: sanitized };
  }

  if (opts.disable || opts.remove) {
    const existing = findExistingBriefingJob(listJobs());
    if (!existing) {
      log('SAUL_BRIEFING=not_found');
      return { action: opts.remove ? 'remove' : 'disable', found: false };
    }
    if (opts.dryRun) {
      log(`SAUL_BRIEFING_DRY_RUN=${opts.remove ? 'remove' : 'disable'}:${existing.id}`);
      return { action: 'dry-run', jobId: existing.id };
    }
    if (opts.remove) {
      execOpenClaw(opts.container, ['cron', 'rm', existing.id, '--json']);
      log(`SAUL_BRIEFING_REMOVED=${existing.id}`);
      return { action: 'remove', jobId: existing.id };
    }
    execOpenClaw(opts.container, ['cron', 'edit', existing.id, '--disable', '--json']);
    log(`SAUL_BRIEFING_DISABLED=${existing.id}`);
    return { action: 'disable', jobId: existing.id };
  }

  // Trigger existing job immediately when --now is passed without --city
  if (opts.now && !opts.city) {
    const existing = findExistingBriefingJob(listJobs());
    if (!existing) throw Error('briefing_job_not_registered');
    if (opts.dryRun) {
      log(`SAUL_BRIEFING_DRY_RUN=run_now:${existing.id}`);
      return { action: 'dry-run', jobId: existing.id };
    }
    const runOut = execOpenClaw(opts.container, ['cron', 'run', existing.id, '--wait', '--json']);
    const runResult = parseJsonOutput(runOut);
    log(`SAUL_BRIEFING_RUN=${JSON.stringify({ jobId: existing.id, ok: runResult.ok ?? true, status: runResult.status ?? 'triggered' })}`);
    return { action: 'run', jobId: existing.id, runResult };
  }

  if (!opts.city) throw Error('city_required_for_setup');
  const cronExpr = parseTimeToCron(opts.time);
  const recipient = opts.to ?? (await resolveDefaultWhatsAppRecipient(opts.config));

  if (opts.dryRun) {
    const addArgs = buildCronAddArgs({
      city: opts.city,
      to: recipient,
      cronExpr,
      timezone: opts.tz,
      textOnly: opts.textOnly,
      timeoutSeconds: opts.timeoutSeconds,
    });
    log(
      `SAUL_BRIEFING_DRY_RUN=${JSON.stringify({
        declarationKey: BRIEFING_DECLARATION_KEY,
        cronExpr,
        tz: opts.tz,
        textOnly: opts.textOnly,
        channel: 'whatsapp',
        toMasked: maskE164(recipient),
        tool: BRIEFING_TOOL_NAME,
        argCount: addArgs.length,
      })}`,
    );
    return { action: 'dry-run', cronExpr, toMasked: maskE164(recipient) };
  }

  const toolUpdate = await ensureDailyBriefingToolAllowed(opts.config);
  const existing = findExistingBriefingJob(listJobs());
  let job;
  if (existing) {
    const editArgs = buildCronEditArgs(existing.id, {
      city: opts.city,
      to: recipient,
      cronExpr,
      timezone: opts.tz,
      textOnly: opts.textOnly,
      timeoutSeconds: opts.timeoutSeconds,
    });
    job = parseJsonOutput(execOpenClaw(opts.container, editArgs));
  } else {
    const addArgs = buildCronAddArgs({
      city: opts.city,
      to: recipient,
      cronExpr,
      timezone: opts.tz,
      textOnly: opts.textOnly,
      timeoutSeconds: opts.timeoutSeconds,
    });
    job = parseJsonOutput(execOpenClaw(opts.container, addArgs));
  }

  const jobId = job.id ?? job.job?.id ?? existing?.id ?? findExistingBriefingJob(listJobs())?.id ?? null;
  log(
    `SAUL_BRIEFING_REGISTERED=${JSON.stringify({
      jobId,
      mode: existing ? 'updated' : 'created',
      configToolAdded: toolUpdate.updated,
      cronExpr,
      tz: opts.tz,
      channel: 'whatsapp',
      toMasked: maskE164(recipient),
      textOnly: opts.textOnly,
    })}`,
  );

  let runResult = null;
  if (opts.now && jobId) {
    const runOut = execOpenClaw(opts.container, ['cron', 'run', jobId, '--wait', '--json']);
    runResult = parseJsonOutput(runOut);
    log(`SAUL_BRIEFING_RUN=${JSON.stringify({ jobId, ok: runResult.ok ?? true, status: runResult.status ?? 'triggered' })}`);
  }

  return { action: existing ? 'updated' : 'created', jobId, configToolAdded: toolUpdate.updated, runResult };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSetupMorningBriefing().catch((error) => {
    console.error(`setup-morning-briefing failed: ${error.message}`);
    process.exitCode = 1;
  });
}
