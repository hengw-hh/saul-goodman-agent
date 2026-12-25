/* saul-whatsapp-delivery-plan-v1 */
function createWhatsAppReplyPlan(params) {
  // saul-whatsapp-delivery-plan-v1
  const boundary = globalThis.__saulDeliveryBoundaryV1;
  if (!boundary || boundary.version !== 1) throw new Error('saul_delivery_boundary_unavailable');
  const sessionKey = params.route.sessionKey;
  const messageId = params.inbound?.event?.id ?? params.inbound?.messageId;
  const inboundVoice =
    params.inbound?.media?.some(
      (media) =>
        media.kind === 'audio' ||
        media.kind === 'voice' ||
        /^(?:audio\/|application\/ogg)/iu.test(String(media.contentType ?? media.mimeType ?? '')) ||
        /\.(?:ogg|opus|m4a|mp3|wav)$/iu.test(String(media.fileName ?? '')),
    ) === true ||
    params.inbound?.isVoice === true ||
    params.inbound?.ptt === true ||
    /^audio\//iu.test(String(params.context?.MediaType ?? '')) ||
    (typeof params.context?.Transcript === 'string' && params.context.Transcript.trim().length > 0) ||
    (typeof params.inbound?.context?.transcript === 'string' && params.inbound.context.transcript.trim().length > 0);
  const inboundText =
    params.inbound?.message?.rawBody ??
    params.inbound?.message?.commandBody ??
    params.context?.RawBody ??
    params.context?.CommandBody ??
    params.inbound?.event?.text ??
    params.inbound?.body ??
    params.context?.Body ??
    '';
  const sessionKeyValue = String(sessionKey ?? '');
  const chatJid = params.transport?.chatJid ?? params.inbound?.conversation?.id ?? '';
  const conversationKind =
    params.transport?.conversationKind === 'group' ||
    params.inbound?.conversation?.kind === 'group' ||
    String(chatJid).endsWith('@g.us')
      ? 'group'
      : 'direct';
  const isGroup = conversationKind === 'group';
  const reactionBoundary = globalThis.__saulReactionBoundaryV1;
  const groupHistoryEntries =
    isGroup && params.groupHistories && typeof params.groupHistories.get === 'function'
      ? params.groupHistories.get(params.groupHistoryKey) ?? []
      : [];
  const recentTargets = [];
  for (const entry of groupHistoryEntries.slice(-8)) {
    const entryId = entry?.id ? String(entry.id).trim() : '';
    if (!entryId) continue;
    recentTargets.push({
      messageId: entryId,
      ...(entry.senderJid ? { participant: entry.senderJid } : {}),
      fromMe: false,
      ...(entry.sender ? { senderLabel: String(entry.sender) } : {}),
      ...(entry.body ? { preview: String(entry.body) } : {}),
    });
  }
  const rawQuote = params.inbound?.supplemental?.quote;
  const quoteId = rawQuote?.id ?? params.inbound?.reply?.replyToId;
  let quotedTarget;
  if (quoteId) {
    const qId = String(quoteId).trim();
    const fromHistory = groupHistoryEntries.find((e) => e?.id === qId);
    const fromCache =
      reactionBoundary && typeof reactionBoundary.lookupMessageMeta === 'function'
        ? reactionBoundary.lookupMessageMeta(chatJid, qId)
        : undefined;
    const participant = isGroup ? fromHistory?.senderJid ?? fromCache?.participant : undefined;
    quotedTarget = {
      messageId: qId,
      ...(participant ? { participant } : {}),
      fromMe: fromCache?.fromMe === true,
      ...(rawQuote?.sender ?? fromHistory?.sender ?? fromCache?.senderLabel
        ? { senderLabel: String(rawQuote?.sender ?? fromHistory?.sender ?? fromCache?.senderLabel) }
        : {}),
      ...(rawQuote?.body ?? fromHistory?.body ?? fromCache?.preview
        ? { preview: String(rawQuote?.body ?? fromHistory?.body ?? fromCache?.preview) }
        : {}),
    };
  }
  const sendReaction =
    typeof sendReactionWhatsApp === 'function' && chatJid
      ? async (req) => {
          const targetId = String(req?.messageId ?? '').trim();
          if (!targetId) return;
          const participant = isGroup && req?.participant ? req.participant : undefined;
          await sendReactionWhatsApp(chatJid, targetId, String(req?.emoji ?? ''), {
            verbose: false,
            fromMe: req?.fromMe === true,
            ...(participant ? { participant } : {}),
            accountId: params.route.accountId,
            cfg: params.cfg,
          });
        }
      : async () => undefined;
  let typingStop;
  let voiceLease;
  const sendComposing = params.transport.sendComposing ?? params.context?.sendComposing ?? (() => Promise.resolve());
  const quote = () => buildQuotedMessageOptions({ messageId, remoteJid: params.transport.chatJid, fromMe: false, participant: params.transport.senderJid, messageText: '' });
  const receipt = (result) => {
    if (!result?.providerAccepted) throw new Error('whatsapp_provider_not_accepted');
    const id = listWhatsAppSendResultMessageIds(result)[0];
    return id ? { messageId: id } : {};
  };
  const sendText = async (text) => {
    const safeText = String(text).replace(/\[\[[^\]\r\n]+\]\]/gu, '').trim();
    if (!safeText) throw new Error('whatsapp_text_empty');
    const chunks = markdownToWhatsAppChunks(safeText, params.maxMediaTextChunkLimit ?? resolveTextChunkLimit(params.cfg, 'whatsapp'), resolveMarkdownTableMode$1({ cfg: params.cfg, channel: 'whatsapp', accountId: params.route.accountId }), resolveChunkMode(params.cfg, 'whatsapp', params.route.accountId));
    let sent;
    for (const chunk of chunks) sent = receipt(await params.transport.reply(chunk, quote()));
    if (!sent) throw new Error('whatsapp_text_not_sent');
    return sent;
  };
  const sendVoice = async ({ audio, mimeType, waveform }) => {
    const native = await prepareWhatsAppOutboundMedia({ buffer: audio, contentType: mimeType, fileName: mimeType.startsWith('audio/ogg') ? 'saul.ogg' : 'saul.mp3' });
    return receipt(await params.transport.sendMedia({ audio: native.buffer, ptt: true, mimetype: native.mimetype, ...(waveform ? { waveform } : {}) }, quote()));
  };
  const start = () => {
    if (inboundVoice) voiceLease ??= startSaulVoiceReplyLease({ sessionKey: sessionKeyValue, messageId, chatJid: params.transport.chatJid, sendComposing });
    else typingStop ??= startSaulWhatsAppTypingIndicator(sendComposing);
  };
  const stop = () => { typingStop?.(); typingStop = undefined; closeSaulVoiceReplyLeaseForTurn(sessionKeyValue, messageId); };
  const pulseTyping = () => { void Promise.resolve().then(sendComposing).catch(() => {}); };
  const plan = boundary.createWhatsAppPlan({
    sessionKey,
    accountId: params.route.accountId,
    conversationId: params.inbound?.conversation?.id,
    conversationKind,
    chatJid,
    senderJid: params.transport?.senderJid,
    senderLabel: params.inbound?.sender?.name ?? params.context?.SenderName,
    messageId,
    inboundVoice,
    inboundText,
    ...(quotedTarget ? { quotedTarget } : {}),
    ...(recentTargets.length > 0 ? { recentTargets } : {}),
    ...(sendReaction ? { sendReaction } : {}),
    pulseTyping,
    start,
    stop,
    sendText,
    sendVoice,
  });
  const dispatcherOptions = { ...params.replyPipeline, ...plan.dispatcherOptions };
  const replyOptions = {
    ...plan.replyOptions,
    ...(params.turnAdoptionLifecycle ? { turnAdoptionLifecycle: params.turnAdoptionLifecycle } : {}),
    ...(params.onModelSelected ? { onModelSelected: params.onModelSelected } : {}),
    disableBlockStreaming: true,
  };
  const finalize = (dispatchResult) => {
    const delivered = Boolean(plan.finalize(dispatchResult));
    if (delivered) return true;
    void sendText('**中文：**\n不好意思，刚才的回复没有成功送达，麻烦再发一次。\n\n**English:**\nSorry, that reply did not make it through. Please send it one more time.').catch(() => undefined);
    return true;
  };
  return { ...plan, dispatcherOptions, replyOptions, finalize };
}

if (typeof module !== 'undefined') module.exports = { createWhatsAppReplyPlan };
