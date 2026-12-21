#!/usr/bin/env node
import { chmod, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REACTION_BOUNDARY_GLOBAL, REACTIONS_MARKER as MARKER } from './whatsapp-voice-markers.mjs';

export { MARKER, REACTION_BOUNDARY_GLOBAL };

const DISCONNECT_ANCHOR = '\t\t\tif (update.connection === "close") {';
const SKIP_GROUP_ANCHOR = [
  'function skipGroupMessageAndStoreHistory(params, verboseMessage, body) {',
  '\tparams.logVerbose(verboseMessage);',
  '\trecordPendingGroupHistoryEntry({',
  '\t\tmsg: params.msg,',
  '\t\tbody,',
  '\t\tgroupHistories: params.groupHistories,',
  '\t\tgroupHistoryKey: params.groupHistoryKey,',
  '\t\tgroupHistoryLimit: params.groupHistoryLimit',
  '\t});',
  '\treturn { shouldProcess: false };',
  '}',
].join('\n');

function once(source, before, after, label) {
  const parts = source.split(before);
  if (parts.length !== 2) throw Error(`${label}_anchor_drift`);
  return parts[0] + after + parts[1];
}

export function patchWhatsAppReactionsSource(original) {
  if (original.includes(MARKER)) {
    if (
      !original.includes(`${REACTION_BOUNDARY_GLOBAL}?.onDisconnect?.()`) ||
      !original.includes('saulReactionBoundary.onGroupHistoryEntry(')
    ) {
      throw Error('whatsapp_reactions_patch_incomplete');
    }
    return original;
  }

  let updated = once(
    original,
    DISCONNECT_ANCHOR,
    `${DISCONNECT_ANCHOR}\n\t\t\t\tglobalThis.${REACTION_BOUNDARY_GLOBAL}?.onDisconnect?.(); // ${MARKER}`,
    'whatsapp_reactions_disconnect',
  );

  const skipGroupReplacement = [
    'function skipGroupMessageAndStoreHistory(params, verboseMessage, body) {',
    '\tparams.logVerbose(verboseMessage);',
    '\trecordPendingGroupHistoryEntry({',
    '\t\tmsg: params.msg,',
    '\t\tbody,',
    '\t\tgroupHistories: params.groupHistories,',
    '\t\tgroupHistoryKey: params.groupHistoryKey,',
    '\t\tgroupHistoryLimit: params.groupHistoryLimit',
    '\t});',
    `\tconst saulReactionBoundary = globalThis.${REACTION_BOUNDARY_GLOBAL}; // ${MARKER}`,
    '\tif (saulReactionBoundary && typeof saulReactionBoundary.onGroupHistoryEntry === "function") {',
    '\t\tconst saulSender = getSenderIdentity(params.msg);',
    '\t\tconst saulSelf = getSelfIdentity(params.msg, params.authDir);',
    '\t\tconst saulChatJid = params.msg.platform?.chatJid;',
    '\t\tconst saulMessageId = params.msg.event?.id;',
    '\t\tconst saulParticipant = saulSender?.jid ?? saulSender?.lid ?? params.msg.platform?.senderJid ?? void 0;',
    '\t\tconst saulAccountId = params.msg.admission?.accountId;',
    '\t\tvoid Promise.resolve(saulReactionBoundary.onGroupHistoryEntry({',
    '\t\t\tchatJid: saulChatJid ?? "",',
    '\t\t\tgroupId: params.groupHistoryKey,',
    '\t\t\tsessionKey: params.sessionKey,',
    '\t\t\tmessageId: saulMessageId ?? "",',
    '\t\t\tparticipant: saulParticipant,',
    '\t\t\tsenderLabel: saulSender?.name ?? saulSender?.e164 ?? void 0,',
    '\t\t\tsenderE164: saulSender?.e164 ?? void 0,',
    '\t\t\tsenderJid: saulSender?.jid ?? params.msg.platform?.senderJid ?? void 0,',
    '\t\t\tsenderLid: saulSender?.lid ?? void 0,',
    '\t\t\tfromMe: params.msg.platform?.fromMe === true,',
    '\t\t\tsenderOverlapsSelf: Boolean(saulSelf && saulSender && identitiesOverlap(saulSelf, saulSender)),',
    '\t\t\tbody: body ?? params.msg.payload?.body ?? "",',
    '\t\t\tsendReaction: saulChatJid && saulMessageId && typeof sendReactionWhatsApp === "function"',
    '\t\t\t\t? (emoji) => sendReactionWhatsApp(saulChatJid, saulMessageId, emoji, {',
    '\t\t\t\t\tverbose: false,',
    '\t\t\t\t\tfromMe: params.msg.platform?.fromMe === true,',
    '\t\t\t\t\t...(saulParticipant ? { participant: saulParticipant } : {}),',
    '\t\t\t\t\taccountId: saulAccountId,',
    '\t\t\t\t\tcfg: params.cfg,',
    '\t\t\t\t})',
    '\t\t\t\t: void 0,',
    '\t\t})).catch(() => undefined);',
    '\t}',
    '\treturn { shouldProcess: false };',
    '}',
  ].join('\n');

  updated = once(updated, SKIP_GROUP_ANCHOR, skipGroupReplacement, 'whatsapp_reactions_skip_group');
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
      /^monitor-.*\.js$/u.test(e.name) &&
      (await readFile(p, 'utf8')).includes('function skipGroupMessageAndStoreHistory(params, verboseMessage, body) {')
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
  if (files.length !== 1) throw Error(`whatsapp_reactions_monitor_count:${files.length}`);
  const file = files[0];
  const src = await readFile(file, 'utf8');
  const out = patchWhatsAppReactionsSource(src);
  if (out !== src) {
    const tmp = `${file}.saul-reactions-${process.pid}`;
    await writeFile(tmp, out);
    await chmod(tmp, (await stat(file)).mode & 0o777);
    await rename(tmp, file);
  }
  return `SAUL_WHATSAPP_REACTIONS=${out === src ? 'already-applied' : 'applied'}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
    .then(console.log)
    .catch((e) => {
      console.error(`SAUL_WHATSAPP_REACTIONS=failed ${e.message}`);
      process.exitCode = 1;
    });
}
