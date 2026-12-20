import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BRIEFING_DECLARATION_KEY,
  BRIEFING_JOB_NAME,
  BRIEFING_TOOL_NAME,
  buildBriefingPrompt,
  buildCronAddArgs,
  buildCronEditArgs,
  ensureDailyBriefingToolAllowed,
  maskE164,
  parseArgs,
  parseTimeToCron,
  resolveDefaultWhatsAppRecipient,
  runSetupMorningBriefing,
} from './setup-morning-briefing.mjs';

test('parseTimeToCron validates HH:MM and builds exact 5-field cron', () => {
  assert.equal(parseTimeToCron('08:00'), '0 8 * * *');
  assert.equal(parseTimeToCron('7:30'), '30 7 * * *');
  assert.equal(parseTimeToCron('23:59'), '59 23 * * *');
  assert.throws(() => parseTimeToCron('24:00'), /invalid_briefing_time/);
  assert.throws(() => parseTimeToCron('8:60'), /invalid_briefing_time/);
  assert.throws(() => parseTimeToCron('bad'), /invalid_briefing_time/);
});

test('buildBriefingPrompt enforces saul_daily_briefing call, bilingual text-only, and privacy boundaries', () => {
  const prompt = buildBriefingPrompt({ city: '上海', timezone: 'Asia/Shanghai', textOnly: true });
  assert.match(prompt, /saul_daily_briefing/);
  assert.match(prompt, /"上海"/);
  assert.match(prompt, /TEXT ONLY/);
  assert.match(prompt, /\*\*中文：\*\*/);
  assert.match(prompt, /\*\*English:\*\*/);
  assert.ok(prompt.indexOf('**中文：**') < prompt.indexOf('**English:**'));
  assert.match(prompt, /Do NOT call saul_remember/);
});

test('buildCronAddArgs and buildCronEditArgs configure isolated exact WhatsApp announce job', () => {
  const addArgs = buildCronAddArgs({
    city: '上海',
    to: '+15055034455',
    cronExpr: '0 8 * * *',
    timezone: 'Asia/Shanghai',
    textOnly: true,
    timeoutSeconds: 90,
  });
  assert.ok(addArgs.includes('--declaration-key'));
  assert.ok(addArgs.includes(BRIEFING_DECLARATION_KEY));
  assert.ok(addArgs.includes('--exact'));
  assert.ok(addArgs.includes('--announce'));
  assert.ok(addArgs.includes('whatsapp'));
  assert.ok(addArgs.includes('+15055034455'));
  assert.ok(addArgs.includes(BRIEFING_TOOL_NAME));

  const editArgs = buildCronEditArgs('job-123', {
    city: '上海',
    to: '+15055034455',
    cronExpr: '30 8 * * *',
    timezone: 'Asia/Shanghai',
  });
  assert.equal(editArgs[0], 'cron');
  assert.equal(editArgs[1], 'edit');
  assert.equal(editArgs[2], 'job-123');
  assert.ok(editArgs.includes('--enable'));
});

test('ensureDailyBriefingToolAllowed and resolveDefaultWhatsAppRecipient preserve existing config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-briefing-'));
  try {
    const cfgPath = join(dir, 'openclaw.json');
    await writeFile(
      cfgPath,
      JSON.stringify(
        {
          tools: { profile: 'minimal', alsoAllow: ['saul_remember', 'saul_recall'] },
          channels: { whatsapp: { allowFrom: ['+15055034455'], enabled: true } },
        },
        null,
        2,
      ),
      'utf8',
    );

    const recipient = await resolveDefaultWhatsAppRecipient(cfgPath);
    assert.equal(recipient, '+15055034455');
    assert.equal(maskE164(recipient), '+15***4455');

    const first = await ensureDailyBriefingToolAllowed(cfgPath);
    assert.equal(first.updated, true);
    const saved = JSON.parse(await readFile(cfgPath, 'utf8'));
    assert.deepEqual(saved.tools.alsoAllow, ['saul_remember', 'saul_recall', BRIEFING_TOOL_NAME]);
    assert.deepEqual(saved.channels.whatsapp.allowFrom, ['+15055034455']);

    // Idempotent second call
    const second = await ensureDailyBriefingToolAllowed(cfgPath);
    assert.equal(second.updated, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runSetupMorningBriefing creates, updates idempotently, runs --now, and masks phone numbers in logs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'saul-briefing-cli-'));
  try {
    const cfgPath = join(dir, 'openclaw.json');
    await writeFile(
      cfgPath,
      JSON.stringify({
        tools: { profile: 'minimal', alsoAllow: ['saul_remember'] },
        channels: { whatsapp: { allowFrom: ['+15055034455'] } },
      }),
      'utf8',
    );

    const calls = [];
    const logs = [];
    let jobs = [];
    const execOpenClaw = (_container, args) => {
      calls.push(args);
      if (args[1] === 'list') return JSON.stringify({ jobs });
      if (args[1] === 'add') {
        const created = {
          id: 'job-001',
          declarationKey: BRIEFING_DECLARATION_KEY,
          name: BRIEFING_JOB_NAME,
          enabled: true,
          schedule: { kind: 'cron', expr: '0 8 * * *', tz: 'Asia/Shanghai' },
          delivery: { channel: 'whatsapp', to: '+15055034455' },
        };
        jobs = [created];
        return JSON.stringify(created);
      }
      if (args[1] === 'edit') {
        return JSON.stringify({ id: args[2], ok: true });
      }
      if (args[1] === 'run') {
        return JSON.stringify({ ok: true, status: 'ok' });
      }
      throw Error(`unexpected_cmd:${args.join(' ')}`);
    };

    // 1. Dry-run makes no docker calls and leaks no raw phone number
    await runSetupMorningBriefing(['--city', '上海', '--config', cfgPath, '--dry-run'], {
      execOpenClaw,
      log: (line) => logs.push(line),
    });
    assert.equal(calls.length, 0);
    assert.ok(!logs.join('\n').includes('+15055034455'));

    // 2. Create + immediate test run
    const created = await runSetupMorningBriefing(['--city', '上海', '--time', '08:00', '--config', cfgPath, '--now'], {
      execOpenClaw,
      log: (line) => logs.push(line),
    });
    assert.equal(created.action, 'created');
    assert.equal(created.jobId, 'job-001');
    assert.ok(calls.some((c) => c[1] === 'add'));
    assert.ok(calls.some((c) => c[1] === 'run' && c[2] === 'job-001'));

    // 3. Re-running updates existing job via cron edit instead of duplicating
    const updated = await runSetupMorningBriefing(['--city', '北京海淀区', '--time', '08:15', '--config', cfgPath], {
      execOpenClaw,
      log: (line) => logs.push(line),
    });
    assert.equal(updated.action, 'updated');
    assert.ok(calls.some((c) => c[1] === 'edit' && c[2] === 'job-001'));

    // 4. Status never leaks raw phone number
    await runSetupMorningBriefing(['--status', '--config', cfgPath], {
      execOpenClaw,
      log: (line) => logs.push(line),
    });
    assert.ok(!logs.join('\n').includes('+15055034455'));
    assert.ok(logs.join('\n').includes('+15***4455'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseArgs rejects conflicting flags and invalid options', () => {
  assert.throws(() => parseArgs(['--disable', '--remove']), /conflicting_actions/);
  assert.throws(() => parseArgs(['--disable', '--now']), /conflicting_actions/);
  assert.throws(() => parseArgs(['--unknown']), /unknown_option/);
});
