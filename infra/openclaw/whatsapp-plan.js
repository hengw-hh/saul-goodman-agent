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
  const plan = boundary.createWhatsAppPlan({ sessionKey, accountId: params.route.accountId, conversationId: params.inbound?.conversation?.id, messageId, inboundVoice, inboundText, start, stop, sendText, sendVoice });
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
