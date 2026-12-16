#!/usr/bin/env node
import { readdir, readFile, stat, writeFile, rename, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ANTI_LOOP_MARKER as MARKER } from './whatsapp-voice-markers.mjs';

export { MARKER };

const IMPORT_LINE =
  `import { createWhatsAppGroupAntiLoopGuard as saulCreateGroupAntiLoopGuard } from "/opt/saul/openclaw/whatsapp-group-anti-loop.mjs"; // ${MARKER}\n` +
  `const saulGroupAntiLoopGuard = saulCreateGroupAntiLoopGuard();\n`;

export function patch(source) {
  if (source.includes(MARKER)) {
    if (!source.includes('saulGroupAntiLoopGuard.evaluate(') || !source.includes('saulGroupAntiLoopGuard.noteOwnerActivity(')) {
      throw Error('whatsapp_anti_loop_patch_incomplete');
    }
    return source;
  }

  const fnAnchor = 'async function applyGroupGating(params) {';
  const fnIdx = source.indexOf(fnAnchor);
  if (fnIdx < 0 || source.indexOf(fnAnchor, fnIdx + 1) >= 0) {
    throw Error('whatsapp_anti_loop_fn_anchor_drift');
  }

  const ownerAnchor = 'const owner = isOwnerSender(baseMentionConfig, params.msg, params.authDir);';
  const ownerIdx = source.indexOf(ownerAnchor, fnIdx);
  if (ownerIdx < 0) throw Error('whatsapp_anti_loop_owner_anchor_drift');

  const returnAnchor = '\treturn { shouldProcess: true };\n}\n//#endregion';
  const returnIdx = source.indexOf(returnAnchor, ownerIdx);
  if (returnIdx < 0) throw Error('whatsapp_anti_loop_return_anchor_drift');

  const ownerInject = `${ownerAnchor}\n\tif (owner) saulGroupAntiLoopGuard.noteOwnerActivity(conversationId);`;
  const guardBlock = [
    `\tconst saulAntiLoopDecision = saulGroupAntiLoopGuard.evaluate({ // ${MARKER}`,
    `\t\tgroupId: conversationId,`,
    `\t\tsenderE164: sender.e164 ?? void 0,`,
    `\t\tsenderJid: sender.jid ?? params.msg.platform?.senderJid ?? void 0,`,
    `\t\tsenderLid: sender.lid ?? void 0,`,
    `\t\tfromMe: params.msg.platform?.fromMe === true,`,
    `\t\tsenderOverlapsSelf: identitiesOverlap(self, sender),`,
    `\t\tisOwner: owner,`,
    `\t\texplicitMention: Boolean((mentionDebug.details?.mentionedJids?.length ?? 0) > 0 || (implicitMentionKinds?.length ?? 0) > 0),`,
    `\t\tbody: mentionMsg.payload?.body ?? ""`,
    `\t});`,
    `\tif (!saulAntiLoopDecision.allow) {`,
    `\t\tparams.logVerbose(\`saul_whatsapp_anti_loop blocked reason=\${saulAntiLoopDecision.reason}\`);`,
    `\t\tif (saulAntiLoopDecision.storeHistory === false) return { shouldProcess: false };`,
    `\t\tconst pendingHistoryBody = params.mentionText === void 0 ? void 0 : formatAudioTranscriptForAgent(params.mentionText);`,
    `\t\treturn skipGroupMessageAndStoreHistory(params, \`saul_whatsapp_anti_loop blocked reason=\${saulAntiLoopDecision.reason}\`, pendingHistoryBody);`,
    `\t}`,
    `\treturn { shouldProcess: true };`,
    `}`,
    `//#endregion`,
  ].join('\n');

  let updated =
    source.slice(0, ownerIdx) +
    ownerInject +
    source.slice(ownerIdx + ownerAnchor.length, returnIdx) +
    guardBlock +
    source.slice(returnIdx + returnAnchor.length);

  updated = IMPORT_LINE + updated;
  return updated;
}

async function walk(root) {
  const out = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    const p = join(root, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (
      e.isFile() &&
      p.split(/[\\/]/u).some((x) => x === 'whatsapp') &&
      /^monitor-.*\.js$/u.test(e.name) &&
      (await readFile(p, 'utf8')).includes('async function applyGroupGating(params) {')
    ) {
      out.push(p);
    }
  }
  return out;
}

function parse(argv) {
  let root;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--whatsapp-root') root = argv[++i];
    else if (argv[i].startsWith('--')) throw Error(`unknown_option:${argv[i]}`);
    else if (!root) root = argv[i];
    else throw Error('too_many_roots');
  }
  if (!root) throw Error('whatsapp_root_required');
  return resolve(root);
}

export async function main(argv = process.argv.slice(2)) {
  const root = parse(argv);
  const files = await walk(root);
  if (files.length !== 1) throw Error(`whatsapp_anti_loop_monitor_count:${files.length}`);
  const file = files[0];
  const src = await readFile(file, 'utf8');
  const out = patch(src);
  if (out !== src) {
    const tmp = `${file}.saul-anti-loop-${process.pid}`;
    await writeFile(tmp, out);
    await chmod(tmp, (await stat(file)).mode & 0o777);
    await rename(tmp, file);
  }
  return `SAUL_WHATSAPP_ANTI_LOOP=${out === src ? 'already-applied' : 'applied'}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
    .then(console.log)
    .catch((e) => {
      console.error(`SAUL_WHATSAPP_ANTI_LOOP=failed ${e.message}`);
      process.exitCode = 1;
    });
}
