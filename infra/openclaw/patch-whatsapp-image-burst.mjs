#!/usr/bin/env node
// Pinned @openclaw/whatsapp 2026.9.4:
// 1. Multi-image sends (albums) arrive as one parent `albumMessage {expectedImageCount}`
//    plus one image message per photo tagged `MEDIA_ALBUM`. Buffer only album children
//    keyed by their parent until expected count arrives (bounded by quiet/max timeouts)
//    and dispatch ONE turn containing all photos (`mediaList` + merged `combinedBody`).
// 2. Single normal images carry no album association and are dispatched immediately.
// 3. HD dual-upload & motion-photo companion messages are deduplicated cleanly so Saul
//    never double-replies to one photo sent in HD mode.
import { chmod, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MARKER = 'saul-whatsapp-image-burst-v1';
export const ALBUM_QUIET_MS = 12_000;
export const ALBUM_MAX_MS = 20_000;
export const ALBUM_EXPECTED_MAX_MS = 45_000;
export const HD_DUP_WINDOW_MS = 15_000;

const helpers = `// ${MARKER}
const SAUL_ALBUM_QUIET_MS = ${ALBUM_QUIET_MS};
const SAUL_ALBUM_MAX_MS = ${ALBUM_MAX_MS};
const SAUL_ALBUM_EXPECTED_MAX_MS = ${ALBUM_EXPECTED_MAX_MS};
const SAUL_HD_DUP_WINDOW_MS = ${HD_DUP_WINDOW_MS};
const SAUL_PAIRED_ASSOCIATION_TYPES = new Set([
\t5, "HD_VIDEO_DUAL_UPLOAD",
\t10, "HD_IMAGE_DUAL_UPLOAD",
\t12, "MOTION_PHOTO",
\t19, "HEVC_VIDEO_DUAL_UPLOAD",
]);
const SAUL_PAIRED_CHILD_MEDIA_TYPES = new Set([
\t2, "HD_VIDEO_CHILD",
\t4, "HD_IMAGE_CHILD",
\t6, "MOTION_PHOTO_CHILD",
\t8, "HEVC_VIDEO_CHILD",
]);
const saulAlbumParents = new Map();
const saulRecentSingleImages = new Map();
function saulNextWrappedMessage(message) {
\tconst wrapper = message?.ephemeralMessage
\t\t?? message?.viewOnceMessage
\t\t?? message?.documentWithCaptionMessage
\t\t?? message?.viewOnceMessageV2
\t\t?? message?.viewOnceMessageV2Extension
\t\t?? message?.editedMessage
\t\t?? message?.associatedChildMessage
\t\t?? message?.groupStatusMessage
\t\t?? message?.groupStatusMessageV2;
\treturn wrapper?.message;
}
function saulMessageChain(message) {
\tconst chain = [];
\tlet current = message;
\tfor (let depth = 0; current && typeof current === "object" && depth < 6; depth++) {
\t\tchain.push(current);
\t\tconst next = saulNextWrappedMessage(current);
\t\tif (!next || chain.includes(next)) break;
\t\tcurrent = next;
\t}
\treturn chain;
}
function saulUnwrapMessage(message) {
\tconst chain = saulMessageChain(message);
\treturn chain.length > 0 ? chain[chain.length - 1] : message;
}
function saulAssociationOf(raw) {
\tfor (const layer of saulMessageChain(raw?.message)) {
\t\tconst association = layer?.messageContextInfo?.messageAssociation;
\t\tif (association) return association;
\t}
\treturn void 0;
}
function saulIsPairedCompanionMessage(msg) {
\tif (!msg || msg.key?.fromMe) return false;
\tconst remoteJid = msg.key?.remoteJid?.trim();
\tif (!remoteJid || saulAlbumIdOf(msg)) return false;
\tconst chain = saulMessageChain(msg.message);
\tif (chain.length === 0) return false;
\tconst sender = (msg.key?.participant ?? remoteJid).trim();
\tconst senderKey = \`\${remoteJid}\\u0000\${sender}\`;
\tconst now = Date.now();
\tfor (const [k, v] of saulRecentSingleImages) if (now - v.at > SAUL_HD_DUP_WINDOW_MS) saulRecentSingleImages.delete(k);
\tconst association = saulAssociationOf(msg);
\tif (association && SAUL_PAIRED_ASSOCIATION_TYPES.has(association.associationType)) {
\t\tsaulRecentSingleImages.delete(senderKey);
\t\tsaulAlbumLog(\`skipped paired association=\${String(association.associationType)}\`);
\t\treturn true;
\t}
\tconst content = chain[chain.length - 1];
\tconst mediaNode = content?.imageMessage ?? content?.videoMessage ?? content?.ptvMessage ?? content?.documentMessage;
\tconst pairedMediaType = mediaNode?.contextInfo?.pairedMediaType;
\tif (pairedMediaType !== void 0 && pairedMediaType !== null && SAUL_PAIRED_CHILD_MEDIA_TYPES.has(pairedMediaType)) {
\t\tsaulRecentSingleImages.delete(senderKey);
\t\tsaulAlbumLog(\`skipped pairedMediaType=\${String(pairedMediaType)}\`);
\t\treturn true;
\t}
\tif (chain.some((layer) => Boolean(layer?.associatedChildMessage?.message))) {
\t\tsaulRecentSingleImages.delete(senderKey);
\t\tsaulAlbumLog("skipped associatedChildMessage");
\t\treturn true;
\t}
\tconst prev = saulRecentSingleImages.get(senderKey);
\tconst img = content?.imageMessage;
\tif (img) {
\t\tconst width = Number(img.width ?? 0);
\t\tconst height = Number(img.height ?? 0);
\t\tif (!(width > 0 && height > 0)) return false;
\t\tconst caption = typeof img.caption === "string" ? img.caption.trim() : "";
\t\tif (prev && now - prev.at <= SAUL_HD_DUP_WINDOW_MS && prev.caption === caption) {
\t\t\tconst ratioDiff = Math.abs(prev.width / prev.height - width / height);
\t\t\tconst prevMax = Math.max(prev.width, prev.height);
\t\t\tconst curMax = Math.max(width, height);
\t\t\tif (ratioDiff <= 0.02 && prev.width !== width && prev.height !== height && Math.max(prevMax, curMax) / Math.min(prevMax, curMax) >= 1.2) {
\t\t\t\tsaulRecentSingleImages.delete(senderKey);
\t\t\t\tsaulAlbumLog(\`deduped dual-quality image \${prev.width}x\${prev.height} -> \${width}x\${height}\`);
\t\t\t\treturn true;
\t\t\t}
\t\t}
\t\tsaulRecentSingleImages.set(senderKey, { width, height, caption, at: now });
\t\treturn false;
\t}
\tconst vid = content?.videoMessage;
\tif (vid && prev && now - prev.at <= SAUL_HD_DUP_WINDOW_MS) {
\t\tconst seconds = Number(vid.seconds ?? 0);
\t\tconst width = Number(vid.width ?? 0);
\t\tconst height = Number(vid.height ?? 0);
\t\tconst caption = typeof vid.caption === "string" ? vid.caption.trim() : "";
\t\tconst ratioMatch = !(width > 0 && height > 0) || Math.abs(prev.width / prev.height - width / height) <= 0.03;
\t\tif (seconds > 0 && seconds <= 4 && (caption === "" || caption === prev.caption) && ratioMatch) {
\t\t\tsaulRecentSingleImages.delete(senderKey);
\t\t\tsaulAlbumLog(\`skipped companion motion clip \${width}x\${height} (\${seconds}s)\`);
\t\t\treturn true;
\t\t}
\t}
\treturn false;
}
function saulAlbumIdOf(raw) {
\tconst association = saulAssociationOf(raw);
\tif (!association) return void 0;
\tconst type = association.associationType;
\tif (type !== 1 && type !== "MEDIA_ALBUM") return void 0;
\tconst parentId = association.parentMessageKey?.id;
\treturn parentId ? \`\${raw.key?.remoteJid ?? ""}:\${parentId}\` : void 0;
}
function saulRememberAlbumParent(raw) {
\tconst album = saulUnwrapMessage(raw?.message)?.albumMessage;
\tconst id = raw?.key?.id;
\tif (!album || !id) return;
\tconst expected = Number(album.expectedImageCount ?? 0) + Number(album.expectedVideoCount ?? 0);
\tif (!(expected > 0)) return;
\tconst now = Date.now();
\tfor (const [key, value] of saulAlbumParents) if (now - value.at > 600000) saulAlbumParents.delete(key);
\tsaulAlbumParents.set(\`\${raw.key?.remoteJid ?? ""}:\${id}\`, { expected, at: now });
}
function saulIsAlbumChild(msg) {
\treturn Boolean(msg?.payload?.albumId) && Boolean(msg?.payload?.media);
}
function saulAlbumWindowMs(configured, startedAt, now, expected) {
\tif (expected !== void 0) return Math.max(configured, Math.max(1, startedAt + SAUL_ALBUM_EXPECTED_MAX_MS - now));
\treturn Math.max(configured, Math.max(1, Math.min(SAUL_ALBUM_QUIET_MS, startedAt + SAUL_ALBUM_MAX_MS - now)));
}
function saulAlbumLaneKey(message, remoteJid) {
\tconst albumId = saulAlbumIdOf(message);
\treturn albumId ? \`album:\${albumId}:\${message.key?.id ?? ""}\` : remoteJid;
}
function saulInspectForClaim(facts, message, context) {
\tconst remoteJid = message?.key?.remoteJid?.trim();
\tif (context?.phase === "claim" && remoteJid && context.claimedLaneKey === remoteJid) return { ...facts, laneKey: remoteJid };
\treturn facts;
}
function saulAlbumLog(text) {
\ttry { console.info(\`[saul-image-burst] \${text}\`); } catch {}
}
function saulPayloadMediaList(payload) {
\tif (Array.isArray(payload?.mediaList) && payload.mediaList.length > 0) return payload.mediaList;
\treturn payload?.media ? [payload.media] : void 0;
}
`;

function replaceOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`${label}_anchor_drift:${count}`);
  return source.replace(before, after);
}

export function patchWhatsAppImageBurstSource(original) {
  if (original.includes(MARKER)) {
    if (!original.includes('saulIsPairedCompanionMessage') || !original.includes('saulPayloadMediaList')) {
      throw new Error('whatsapp_image_burst_patch_incomplete');
    }
    return original;
  }
  let result = replaceOnce(
    original,
    'function createWhatsAppInboundMessageDebouncer(options) {',
    `${helpers}function createWhatsAppInboundMessageDebouncer(options) {`,
    'debouncer_helper',
  );
  result = replaceOnce(
    result,
    '\t\tlaneKey: remoteJid\n\t};',
    '\t\tlaneKey: saulAlbumLaneKey(message, remoteJid)\n\t};',
    'album_ingress_lane',
  );
  result = replaceOnce(
    result,
    'inspect: (admission) => inspectWhatsAppIngressMessage(admission.message),',
    'inspect: (admission, context) => saulInspectForClaim(inspectWhatsAppIngressMessage(admission.message), admission.message, context),',
    'album_claim_inspect',
  );
  result = replaceOnce(
    result,
    'const pendingKeys = /* @__PURE__ */ new Map();',
    'const pendingKeys = /* @__PURE__ */ new Map();\n\tconst saulAlbumState = /* @__PURE__ */ new Map();',
    'album_state',
  );
  result = replaceOnce(
    result,
    '\t\tconst message = {\n\t\t\t...input,\n\t\t\tdebounceMs: options.resolveDebounceMs()\n\t\t};\n\t\tconst key = buildKey(message);',
    '\t\tconst configuredDebounceMs = options.resolveDebounceMs();\n\t\tconst message = {\n\t\t\t...input,\n\t\t\tdebounceMs: configuredDebounceMs\n\t\t};\n\t\tconst baseKey = buildKey(message);\n\t\tconst albumChild = Boolean(baseKey) && saulIsAlbumChild(input);\n\t\tconst key = albumChild ? `${baseKey}\\u0000album:${input.payload.albumId}` : baseKey;\n\t\tlet albumComplete = false;\n\t\tif (albumChild) {\n\t\t\tconst state = saulAlbumState.get(key) ?? { startedAt: Date.now(), count: 0 };\n\t\t\tstate.count++;\n\t\t\tsaulAlbumState.set(key, state);\n\t\t\tconst expected = saulAlbumParents.get(input.payload.albumId)?.expected;\n\t\t\talbumComplete = expected !== void 0 && state.count >= expected;\n\t\t\tmessage.debounceMs = saulAlbumWindowMs(configuredDebounceMs, state.startedAt, Date.now(), expected);\n\t\t\tsaulAlbumLog(`image ${state.count}/${expected ?? "?"} wait=${albumComplete ? 0 : message.debounceMs}ms`);\n\t\t}',
    'album_child_key_window',
  );
  result = replaceOnce(
    result,
    '\t\tawait debouncer.enqueue(message);\n\t};',
    '\t\tawait debouncer.enqueue(message);\n\t\tif (albumComplete) {\n\t\t\tsaulAlbumState.delete(key);\n\t\t\tawait debouncer.flushKey(key);\n\t\t}\n\t};',
    'album_complete_flush',
  );
  result = replaceOnce(
    result,
    'for (const entry of entries) releaseKey(entry);',
    'for (const entry of entries) {\n\t\t\t\treleaseKey(entry);\n\t\t\t\tif (entry.debounceKey) saulAlbumState.delete(entry.debounceKey);\n\t\t\t}',
    'album_state_release',
  );
  result = replaceOnce(
    result,
    '\t\t\t\t\t\t\t\t...last.payload,\n\t\t\t\t\t\t\t\tbody: combinedBody,',
    '\t\t\t\t\t\t\t\t...last.payload,\n\t\t\t\t\t\t\t\tmediaList: orderedEntries.flatMap((entry) => saulPayloadMediaList(entry.payload) ?? []),\n\t\t\t\t\t\t\t\tbody: combinedBody,',
    'merged_album_media_list',
  );
  result = replaceOnce(
    result,
    'const shouldDebounce = (msg) => shouldDebounceTextInbound({',
    'const shouldDebounce = (msg) => saulIsAlbumChild(msg) || shouldDebounceTextInbound({',
    'album_debounce_gate',
  );
  result = replaceOnce(
    result,
    '\t\t\t\tchannelStructuredContext: channelStructuredContext.length > 0 ? channelStructuredContext : void 0,\n\t\t\t\tmedia\n\t\t\t},',
    '\t\t\t\tchannelStructuredContext: channelStructuredContext.length > 0 ? channelStructuredContext : void 0,\n\t\t\t\tmedia,\n\t\t\t\talbumId: media ? saulAlbumIdOf(msg) : void 0\n\t\t\t},',
    'album_id_payload',
  );
  result = replaceOnce(
    result,
    '\t\tfor (const msg of upsert.messages ?? []) {\n\t\t\trememberBaileysMessage(msg.key?.remoteJid, msg.key?.id, msg.message);',
    '\t\tfor (const msg of upsert.messages ?? []) {\n\t\t\tsaulRememberAlbumParent(msg);\n\t\t\tif (saulIsPairedCompanionMessage(msg)) continue;\n\t\t\trememberBaileysMessage(msg.key?.remoteJid, msg.key?.id, msg.message);',
    'album_parent_and_hd_dedup',
  );
  result = replaceOnce(
    result,
    'const media = await toInboundMediaFactsWithMetadata(params.msg.payload.media ? [{\n\t\tpath: params.msg.payload.media?.path,\n\t\turl: params.msg.payload.media?.url ?? params.msg.payload.media?.path,\n\t\tcontentType: params.msg.payload.media?.type,\n\t\tkind: params.msg.payload.media?.kind\n\t}] : void 0,',
    'const media = await toInboundMediaFactsWithMetadata(saulPayloadMediaList(params.msg.payload)?.map((item) => ({\n\t\tpath: item.path,\n\t\turl: item.url ?? item.path,\n\t\tcontentType: item.type,\n\t\tkind: item.kind\n\t})),',
    'inbound_media_facts',
  );
  return result;
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

async function findMonitorFile(root) {
  const matches = [];
  for (const f of await walk(root)) {
    const base = f.split(/[\\/]/u).at(-1) ?? '';
    if (/^monitor-.*\.js$/u.test(base) && (await readFile(f, 'utf8')).includes('function createWhatsAppInboundMessageDebouncer(')) {
      matches.push(f);
    }
  }
  if (matches.length !== 1) throw new Error(`whatsapp_image_burst_target_count:${matches.length}`);
  return matches[0];
}

function parseArgs(argv) {
  if (argv.length === 2 && argv[0] === '--whatsapp-root' && argv[1] && !argv[1].startsWith('--')) {
    return { whatsappRoot: resolve(argv[1]) };
  }
  throw new Error('usage: patch-whatsapp-image-burst.mjs --whatsapp-root <dir>');
}

export async function main(argv = process.argv.slice(2)) {
  const { whatsappRoot } = parseArgs(argv);
  const file = await findMonitorFile(whatsappRoot);
  const original = await readFile(file, 'utf8');
  const patched = patchWhatsAppImageBurstSource(original);
  if (patched === original) {
    console.log('SAUL_WHATSAPP_IMAGE_BURST=already-applied');
    return 'already-applied';
  }
  const tmp = `${file}.saul-image-burst-${process.pid}`;
  await writeFile(tmp, patched, 'utf8');
  await chmod(tmp, (await stat(file)).mode & 0o777);
  await rename(tmp, file);
  console.log('SAUL_WHATSAPP_IMAGE_BURST=applied');
  return 'applied';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`SAUL_WHATSAPP_IMAGE_BURST=failed ${error.message}`);
    process.exitCode = 1;
  });
}
