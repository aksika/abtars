import { createHash } from "node:crypto";
import { getPlatformCommands } from "../../components/command-registry.js";
import { abtarsHome } from "../../paths.js";
/**
 * Telegram platform adapter — wraps TelegramApi, TelegramPoller, SecurityGate.
 * Handles Telegram-specific pre-processing (voice, reactions, groups, mentions)
 * then delegates to the shared message pipeline.
 */

import { TelegramApi } from "./telegram-api.js";
import { TelegramPoller } from "./telegram-poller.js";
import { createFileOffsetStore } from "./offset-store.js";
import { SecurityGate } from "../../components/security-gate.js";
import { ResponseFormatter } from "../../components/response-formatter.js";
import { formatReactionSignal, routeReaction } from "../../components/reactions.js";
import { cleanResponse } from "../../components/clean-response.js";

export const TELEGRAM_CAPABILITIES: PlatformCapabilities = { voice: true, reactions: true, typing: true, threads: true };
import { logInfo, logWarn, logError, logDebug } from "../../components/logger.js";
import { logAndSwallow } from "../../components/log-and-swallow.js";
import { handleInboundMessage, resetAndPrepare, type PipelineDeps } from "../../components/message-pipeline.js";
import type { PlatformAdapter, PlatformCapabilities, InboundMessage, SendOpts, DegradedInboundRoute } from "../../types/platform.js";
import type { TelegramUpdate } from "../../types/index.js";
import type { ConversationBuffer } from "../../components/conversation-buffer.js";
import type { IKiroTransport } from "../../components/transport/kiro-transport.js";
import type { AbtarsMemoryRuntime } from "../../components/memory-runtime.js";
import { loadUsers } from "../../components/user-registry.js";
import { isModelPickerCallback, handleModelPickerCallback } from "./telegram-model-picker.js";
import { isCodingCallback, handleCodingCallback } from "./telegram-coding-projection.js";

const TAG = "telegram";

export interface TelegramAdapterConfig {
  botToken: string;
  allowedUserIds: Set<number>;
  pollTimeoutS: number;
}

export interface TelegramAdapterDeps {
  pipeline: PipelineDeps;
  conversationBuffer: ConversationBuffer;
  transport: IKiroTransport;
  memoryRuntime: AbtarsMemoryRuntime;
  sessionManager: { getActiveSessionId(userId: string, platform: string): string };
  actionGate?: { handleCallback(data: string): boolean } | null;
  /**
   * #1831: degraded-mode route, present only while the full pipeline is
   * unwired. Its presence means "unwired" — route inbound to it, never to
   * the placeholder pipeline and never a silent return. Removed by wiring.
   */
  degraded?: DegradedInboundRoute;
}

export class TelegramAdapter implements PlatformAdapter {
  readonly name = "telegram" as const;
  readonly capabilities: PlatformCapabilities = TELEGRAM_CAPABILITIES;

  private readonly api: TelegramApi;
  private readonly securityGate: SecurityGate;
  private readonly formatter = new ResponseFormatter();
  private readonly config: TelegramAdapterConfig;
  private deps: TelegramAdapterDeps;
  private poller: TelegramPoller | null = null;
  private botUsername = "";
  _pendingSlot: string | undefined;
  _modelPickerCache: string[] = [];

  constructor(config: TelegramAdapterConfig, deps: TelegramAdapterDeps) {
    this.api = new TelegramApi(config.botToken);
    this.securityGate = new SecurityGate(loadUsers());
    this.config = config;
    this.deps = deps;
  }

  /** Late-bind: replace pipeline deps after construction (used by graph boot). */
  setMessageHandler(deps: TelegramAdapterDeps): void { this.deps = deps; }

  /** Send a system notification to a chat (fire-and-forget). */
  sendNotification(chatId: string, text: string): void {
    this.api.sendMessage(parseInt(chatId, 10), text).catch(err => logAndSwallow(TAG, "sendNotification", err));
  }

  /** Reset session after model switch — saves idle state, clears buffer, marks pendingStart. */
  private async resetSessionForModelSwitch(chatId: number, reason = "model-switch"): Promise<void> {
    await this.api.sendMessage(chatId, "Resetting session…");
    const p = this.deps.pipeline;
    const sessionKey = `telegram:${chatId}`;
    const bufKey = `telegram:${chatId}`;
    await p.idleSave.save(sessionKey, chatId);
    await resetAndPrepare({
      transport: this.deps.transport, sessionKey, reason,
      conversationBuffer: this.deps.conversationBuffer, bufKey,
    });
    if (p.memoryConfig.memoryEnabled) {
      const reg = loadUsers();
      const user = reg.byPlatformId.get(String(chatId));
      if (user) p.updateCtxStart(p.memoryConfig.memoryDir, user.userId);
    }
  }

  async start(): Promise<void> {
    const botInfo = await this.api.getMe();
    this.botUsername = botInfo.username?.toLowerCase() ?? "";
    logInfo(TAG, `🤖 Bot: @${botInfo.username}`);

    await this.api.setMyCommands(getPlatformCommands("telegram").map(c => ({ command: c.name, description: c.description })))
      .catch((err) => logWarn(TAG, `setMyCommands failed: ${err instanceof Error ? err.message : String(err)}`));

    // #1635 — register the adapter for interactive coding projection + inline
    // control callbacks.
    const { setTelegramCodingDelivery } = await import("./telegram-coding-projection.js");
    setTelegramCodingDelivery(this, this.api);

    const home = abtarsHome();
    const offsetStore = createFileOffsetStore(`${home}/state/telegram-offset`);
    this.poller = new TelegramPoller(this.api, this.config.pollTimeoutS, (u) => this.handleUpdate(u), offsetStore);
    await this.poller.start();
  }

  stop(): void {
    this.poller?.stop();
    this.poller = null;
  }

  authorize(msg: InboundMessage): boolean {
    return this.securityGate.authorizeById(msg.senderId);
  }

  async sendMessage(channelId: string, text: string, opts?: SendOpts): Promise<number | undefined> {
    const chatId = parseInt(channelId, 10);
    const sendOpts: Record<string, unknown> = {};
    if (opts?.threadId) sendOpts.message_thread_id = parseInt(opts.threadId, 10);
    if (opts?.parseMode) sendOpts.parse_mode = opts.parseMode;
    if (opts?.reply_markup) sendOpts.reply_markup = opts.reply_markup;
    return this.api.sendMessage(chatId, text, sendOpts);
  }

  async editMessage(channelId: string, messageId: number, text: string): Promise<void> {
    const chatId = parseInt(channelId, 10);
    await this.api.editMessageText(chatId, messageId, text);
  }

  chunkResponse(text: string): string[] {
    return this.formatter.chunkText(text);
  }

  async sendTyping(channelId: string, threadId?: string): Promise<void> {
    await this.api.sendChatAction(parseInt(channelId, 10), "typing", threadId ? parseInt(threadId, 10) : undefined);
  }

  async setReaction(channelId: string, messageId: number, emoji: string): Promise<void> {
    if (messageId <= 0) return;
    try {
      const reaction = emoji ? [{ type: "emoji" as const, emoji }] : [];
      await this.api.setMessageReaction(parseInt(channelId, 10), messageId, reaction);
    } catch (err) {
      logDebug(TAG, `React failed (${emoji || "remove"}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async downloadVoice(fileId: string): Promise<Buffer> {
    const fileInfo = await this.api.getFile(fileId);
    if (!fileInfo.file_path) throw new Error("No file_path returned");
    return this.api.downloadFile(fileInfo.file_path);
  }

  async sendVoice(channelId: string, audio: Buffer, opts?: SendOpts): Promise<void> {
    const sendOpts: Record<string, unknown> = {};
    if (opts?.threadId) sendOpts.message_thread_id = parseInt(opts.threadId, 10);
    await this.api.sendVoice(parseInt(channelId, 10), audio, sendOpts);
  }

  /** Send a file from disk as a Telegram document. */
  async sendDocument(channelId: string, filePath: string, caption?: string, opts?: SendOpts): Promise<number> {
    const sendOpts: { message_thread_id?: number } = {};
    if (opts?.threadId) sendOpts.message_thread_id = parseInt(opts.threadId, 10);
    return this.api.sendDocument(parseInt(channelId, 10), filePath, caption, sendOpts);
  }

  injectMessage(msg: InboundMessage): void {
    // Telegram's synthetic-update path intentionally rebuilds a platform
    // message and would drop trusted internal metadata. Automatic boot
    // greetings therefore take the same direct in-process route as Discord;
    // external Telegram updates never populate `internal`.
    if (msg.internal) {
      if (!this.securityGate.authorizeById(msg.senderId)) {
        logWarn(TAG, `Unauthorized synthetic message from ${msg.senderId}`);
        return;
      }
      // #1831: a synthetic message while unwired takes the degraded route,
      // never the full pipeline with placeholder deps.
      const degraded = this.deps.degraded;
      if (degraded) {
        void degraded.handle(msg, this).catch((err) => {
          logError(TAG, `Degraded synthetic dispatch error: ${err instanceof Error ? err.message : String(err)}`);
        });
        return;
      }
      handleInboundMessage(msg, this, this.deps.pipeline).catch(err => {
        logError(TAG, `Synthetic message handling failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }
    if (!this.poller) return;
    this.poller.injectUpdate({
      update_id: 0,
      message: {
        message_id: 0,
        from: { id: parseInt(msg.channelId, 10), is_bot: false, first_name: "queued" },
        chat: { id: parseInt(msg.channelId, 10), type: "private" },
        date: Math.floor(Date.now() / 1000),
        text: msg.text,
        ...(msg.threadId ? { message_thread_id: parseInt(msg.threadId, 10) } : {}),
      },
    });
  }

  // --- Internal: Telegram update handler ---

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    logDebug(TAG, `Update: ${JSON.stringify(update).slice(0, 200)}`);

    if (update.callback_query) {
      const data = update.callback_query.data ?? "";
      const chatId = update.callback_query.message?.chat?.id;
      this.api.answerCallbackQuery(update.callback_query.id).catch(err => logAndSwallow(TAG, "answerCallbackQuery", err));
      if (!chatId) return;

      try {
      if (isCodingCallback(data)) {
        await handleCodingCallback(data, chatId);
      } else if (isModelPickerCallback(data)) {
        await handleModelPickerCallback(data, chatId, this.api, this, {
          transport: this.deps.transport as any,
          pipeline: this.deps.pipeline as any,
          resetSessionForModelSwitch: (cid, reason) => this.resetSessionForModelSwitch(cid, reason),
        });
      } else if (data.startsWith("model:")) {
        // Legacy callback — direct model switch
        const newModel = data.slice(6);
        const transport = this.deps.transport;
        if ("setModel" in transport && typeof (transport as { setModel: unknown }).setModel === "function") {
          try {
            await (transport as { setModel: (m: string) => Promise<void> | void }).setModel(newModel);
            await this.resetSessionForModelSwitch(chatId);
            if (chatId) await this.api.sendMessage(chatId, `🤖 Model switched → ${newModel}`);
          } catch (err) {
            if (chatId) await this.api.sendMessage(chatId, `❌ Model switch failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } else if (data.startsWith("auth:")) {
        // ActionGate authorization callback
        if (this.deps.actionGate?.handleCallback(data)) {
          await this.api.sendMessage(chatId, "✓ Responded.");
        }
      }
      } catch (err) {
        logWarn(TAG, `Callback handler error: ${err instanceof Error ? err.message : String(err)}`);
        this.api.sendMessage(chatId, `⚠️ Action failed — try again.`).catch(err2 => logAndSwallow(TAG, "sendMessage action failed", err2));
      }
      return;
    }

    if (update.message_reaction) {
      await this.handleReaction(update);
      return;
    }

    const message = update.message ?? (update.edited_message?.text?.startsWith("/") ? update.edited_message : undefined);
    if (!message?.from) return;

    const hasText = Boolean(message.text);
    const hasVoice = Boolean(message.voice || message.audio);
    const hasPhoto = Boolean(message.photo?.length);
    const hasDocument = Boolean(message.document);
    if (!hasText && !hasVoice && !hasPhoto && !hasDocument) return;

    const chatId = message.chat.id;
    const isGroup = message.chat.type === "group" || message.chat.type === "supergroup";
    const threadId = isGroup ? message.message_thread_id : undefined;
    const messageId = message.message_id;
    const senderName = message.from.first_name || message.from.username || `id:${message.from.id}`;
    const bufKey = threadId != null ? `tg:${chatId}:${threadId}` : `tg:${chatId}`;

    let text = message.text ?? "";
    let isVoiceNote = false;
    let voiceFileId: string | undefined;

    // --- Voice note pre-processing ---
    if (hasVoice && !hasText) {
      if (!this.deps.pipeline.sttConfig) {
        if (isGroup) {
          this.deps.conversationBuffer.push(bufKey, senderName, "[voice note - STT disabled]");
        } else if (this.securityGate.authorizeById(String(message.from?.id))) {
          await this.api.sendMessage(chatId, "🎤 Voice notes require STT (set GROQ_API_KEY).", { message_thread_id: threadId });
        }
        return;
      }

      if (!this.securityGate.authorizeById(String(message.from?.id))) {
        if (isGroup) this.deps.conversationBuffer.push(bufKey, senderName, "[voice note]");
        return;
      }

      // For groups: we need to transcribe first to check for bot mention
      if (isGroup) {
        try {
          await this.setReaction(String(chatId), messageId, "👀");
          const voiceFile = message.voice || message.audio;
          const audioBuffer = await this.downloadVoice(voiceFile!.file_id);
          const { transcribeAudio } = await import("../../components/stt.js");
          const result = await transcribeAudio(audioBuffer, "voice.ogg", this.deps.pipeline.sttConfig!);
          const transcript = result.text;

          if (!transcript) {
            await this.setReaction(String(chatId), messageId, "");
            this.deps.conversationBuffer.push(bufKey, senderName, "[voice note - empty]");
            return;
          }

          const mentionRe = new RegExp(`@?${this.botUsername}\\b`, "i");
          if (!mentionRe.test(transcript) && !transcript.startsWith("/")) {
            await this.setReaction(String(chatId), messageId, "");
            this.deps.conversationBuffer.push(bufKey, senderName, `[voice] ${transcript}`);
            logDebug(TAG, `Buffered voice transcript: "${transcript.slice(0, 60)}"`);
            return;
          }
          text = transcript.replace(mentionRe, "").trim();
          isVoiceNote = true;
          if (!text) { await this.setReaction(String(chatId), messageId, ""); return; }
        } catch (err) {
          logError(TAG, "Voice transcription failed", err);
          await this.setReaction(String(chatId), messageId, "");
          return;
        }
      } else {
        // DM voice: let pipeline handle STT
        isVoiceNote = true;
        voiceFileId = (message.voice || message.audio)!.file_id;
      }
    }

    // --- Group text filtering ---
    if (!isVoiceNote && isGroup) {
      const mentionRe = new RegExp(`@${this.botUsername}\\b`, "i");
      const isMention = mentionRe.test(text);
      const isCommand = text.startsWith("/");

      if (!isMention && !isCommand) {
        this.deps.conversationBuffer.push(bufKey, senderName, text);
        logDebug(TAG, `Buffered group msg from ${senderName}: "${text.slice(0, 60)}"`);
        return;
      }

      if (isMention) {
        text = text.replace(mentionRe, "").trim();
        if (!text) return;
      }
    }

    // --- Security ---
    if (!isVoiceNote && !this.securityGate.authorizeById(String(message.from?.id))) {
      if (isGroup) this.deps.conversationBuffer.push(bufKey, senderName, text);
      logWarn(TAG, `Unauthorized user ${message.from.id}`);
      return;
    }

    // --- Photo/document handling ---
    let mediaPath: string | undefined;

    if ((hasPhoto || hasDocument) && this.securityGate.authorizeById(String(message.from?.id))) {
      try {
        const { saveInboundMedia } = await import("../../components/media-utils.js");
        let fileId: string;
        let extHint: string | undefined;
        let claimedMime: string | undefined;

        if (hasPhoto) {
          const photo = message.photo![message.photo!.length - 1]!;
          fileId = photo.file_id;
          extHint = ".jpg";
        } else {
          fileId = message.document!.file_id;
          extHint = message.document!.file_name ? "." + (message.document!.file_name.split(".").pop() ?? "") : undefined;
          claimedMime = message.document!.mime_type;
        }

        const buf = await this.downloadVoice(fileId); // reuse file download
        const saved = await saveInboundMedia(buf, chatId, { extHint, claimedMime });
        if (saved) {
          mediaPath = saved.path;
          if (!text) text = message.caption ?? `User sent a ${saved.isImage ? "photo" : "file"}.`;
        } else {
          if (!text) text = "⚠️ File too large (max 16MB).";
        }
      } catch (err) {
        logWarn(TAG, `Media download failed: ${err instanceof Error ? err.message : String(err)}`);
        if (!text) text = "⚠️ Failed to download media.";
      }
    }

    // --- Reply context ---
    const reply = message.reply_to_message;
    if (reply?.text) {
      const replyFrom = reply.from?.first_name ?? "someone";
      text = `[Replying to ${replyFrom}: "${reply.text.slice(0, 500)}"]\n${text}`;
    }

    // --- Reply-to-photo: re-download and inject (#668) ---
    if (reply?.photo?.length && !mediaPath && this.securityGate.authorizeById(String(message.from?.id))) {
      try {
        const { saveInboundMedia } = await import("../../components/media-utils.js");
        const photo = reply.photo[reply.photo.length - 1]!;
        const buf = await this.downloadVoice(photo.file_id);
        const saved = await saveInboundMedia(buf, chatId, { extHint: ".jpg" });
        if (saved) mediaPath = saved.path;
      } catch (err) {
        logWarn(TAG, `Reply-to-photo download failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // --- Dispatch to pipeline ---
    const resolvedUser = loadUsers().byPlatformId.get("telegram:" + message.from.id)?.userId ?? "unknown";
    const inbound: InboundMessage = {
      platform: "telegram",
      channelId: String(chatId),
      userId: resolvedUser,
      senderId: String(message.from.id),
      senderName,
      text,
      timestamp: message.date * 1000,
      threadId: threadId != null ? String(threadId) : undefined,
      messageId,
      isGroup,
      isVoice: isVoiceNote,
      voiceFileId,
      mediaPath,
      rawPlatformData: message,
    };

    // /stop, /ctrlc, /restart now handled in commandMiddleware (platform-agnostic)

    // #512: commands bypass the sequential await — execute immediately even if agent is mid-stream
    if (text.startsWith("/") && !text.startsWith("//")) {
      // #1831: while unwired, route to the degraded handler — never drop silently.
      const degraded = this.deps.degraded;
      if (degraded) {
        degraded.handle(inbound, this).catch((err) => {
          logError(TAG, `Degraded command dispatch error: ${err instanceof Error ? err.message : String(err)}`);
        });
        return;
      }
      handleInboundMessage(inbound, this, this.deps.pipeline).catch((err) => {
        logError(TAG, `Command dispatch error: ${err instanceof Error ? err.message : String(err)}`);
      });
      return;
    }

    // #1831: while unwired, route to the degraded handler — never drop silently.
    const degraded = this.deps.degraded;
    if (degraded) {
      await degraded.handle(inbound, this);
      return;
    }
    await handleInboundMessage(inbound, this, this.deps.pipeline);
  }

  private async handleReaction(update: TelegramUpdate): Promise<void> {
    const reaction = update.message_reaction!;
    const user = reaction.user;
    if (!user) { logDebug(TAG, "Reaction update missing user field"); return; }
    if (user.is_bot) return;

    const oldEmojis = new Set(reaction.old_reaction.map((r) => r.emoji));
    const added = reaction.new_reaction.filter((r) => !oldEmojis.has(r.emoji));
    if (added.length === 0) return;

    const senderName = user.first_name || user.username || `id:${user.id}`;
    const emojis = added.map((r) => r.emoji);
    logInfo(TAG, `Reaction ${emojis.join("")} from ${senderName} on msg ${reaction.message_id}`);

    const isAuthorized = this.securityGate.authorizeById(String(user.id));
    const chatId = reaction.chat.id;
    const route = routeReaction(isAuthorized, reaction.chat.type);

    // #1928 A13: reactions track which delivered answer they target. The
    // cite/reject feedback write was retired, so the suffix reports tracking
    // only — never a learning outcome.
    let feedbackSuffix = "";
    if (isAuthorized && this.deps.memoryRuntime.state === "ready") {
      const { resolveReactionAnswer } = await import("../../components/answer-evidence.js");
      const record = await resolveReactionAnswer("telegram", String(chatId), String(reaction.message_id));
      const actorUserId = loadUsers().byPlatformId.get(`telegram:${user.id}`)?.userId;
      if (!record) {
        logDebug(TAG, `Reaction on msg ${reaction.message_id} — no delivered answer record (no-op)`);
        feedbackSuffix = " (memory: no answer record)";
      } else if (!actorUserId || actorUserId !== record.principal) {
        logDebug(TAG, `Reaction actor mismatch on msg ${reaction.message_id} — tracking denied`);
        feedbackSuffix = " (memory: actor mismatch)";
      } else {
        logDebug(TAG, `Reaction on msg ${reaction.message_id} — answer tracked (${record.support.length} ref(s))`);
        feedbackSuffix = " (memory: answer tracked)";
        // #1980: memory semantics live in abmind. Best-effort; the chat flow
        // and the model signal never depend on this write.
        if (typeof this.deps.memoryRuntime.supports === "function"
          && this.deps.memoryRuntime.supports("react") && record.support.length > 0) {
          const idempotencyKey = createHash("sha256")
            .update(`telegram\0${chatId}\0${reaction.message_id}\0${user.id}\0${[...emojis].sort().join(",")}`, "utf-8")
            .digest("hex");
          try {
            const result = await this.deps.memoryRuntime.react({
              userId: actorUserId,
              conversationId: `telegram:${chatId}`,
              emojis,
              supportRefs: [...record.support],
              idempotencyKey,
            });
            logDebug(TAG, `Reaction memory update: ${result.status} (${result.applied} applied, ${result.ignored} ignored)`);
          } catch (err) {
            logAndSwallow(TAG, "telegram reaction memory", err);
          }
        }
      }
    }

    const signal = formatReactionSignal(senderName, emojis) + feedbackSuffix;

    if (route === "discard") {
      logDebug(TAG, `Unauthorized reaction from user ${user.id}, discarding`);
      return;
    }

    if (route === "buffer") {
      const bufKey = `tg:${chatId}`;
      this.deps.conversationBuffer.push(bufKey, senderName, signal);
      logDebug(TAG, `Buffered reaction signal for group ${chatId}`);
    } else {
      const reactionUser = loadUsers().byPlatformId.get("telegram:" + user.id)?.userId ?? "unknown";
      const activeId = this.deps.sessionManager.getActiveSessionId(reactionUser, "telegram");
      const { spin } = await import("../../components/spin.js");
      const entry = spin.getSessionById(activeId);
      if (entry?.busy) {
        entry.queue.push({ msg: { userId: reactionUser, channelId: String(chatId), senderName, senderId: String(user.id), text: signal, messageId: reaction.message_id, platform: "telegram", timestamp: Date.now(), isGroup: false, isVoice: false }, adapter: this });
        logDebug(TAG, `Queued reaction signal for busy ${activeId} (${entry.queue.length} pending)`);
      } else {
        const queuedMessage = { msg: { userId: reactionUser, channelId: String(chatId), senderName, senderId: String(user.id), text: signal, messageId: reaction.message_id, platform: "telegram", timestamp: Date.now(), isGroup: false, isVoice: false }, adapter: this };
        try {
          // #1271: reaction signal goes through spin() (model-call chokepoint)
          const { result: response } = await spin.spin({
            type: "A", sessionId: activeId, prompt: signal,
            userId: reactionUser, settlementOwner: "spin", await: true,
          });
          logDebug(TAG, `Sent reaction signal to transport for chat ${chatId}`);
          if (response) {
            const { text, reactionEmoji, noReply } = cleanResponse(response);
            if (noReply) { /* silent */ }
            else if (reactionEmoji) {
              try { await this.api.setMessageReaction(chatId, reaction.message_id, [{ type: "emoji", emoji: reactionEmoji }]); }
              catch { await this.sendMessage(String(chatId), reactionEmoji); }
            } else if (text.trim()) {
              await this.sendMessage(String(chatId), text.trim());
            }
          }
        } catch (err) {
          // #1913: a post-admission overlap means another execution owns the
          // transport — queue behind it instead of starting concurrent work
          // or silently losing the signal.
          const { isExecutionOverlapError } = await import("../../components/answer-evidence.js");
          const live = spin.getSessionById(activeId);
          if (isExecutionOverlapError(err) && live) {
            live.queue.push(queuedMessage);
            logDebug(TAG, `Reaction signal queued after overlap on ${activeId} (${live.queue.length} pending)`);
          } else {
            logError(TAG, `Failed to send reaction signal for chat ${chatId}`, err);
          }
        }
      }
    }
  }
}
