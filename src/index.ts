import {
  AdapterRateLimitError,
  AuthenticationError,
  extractFiles,
  NetworkError,
  PermissionError,
  ResourceNotFoundError,
  toBuffer,
  ValidationError,
} from "@chat-adapter/shared";
import {
  type MessageDetail,
  type MessageView,
  Postyard,
  PostyardApiError,
  PostyardError,
  type PostyardOptions,
  type ReplyInput,
  verifyWebhook,
  type WebhookEvent,
  WebhookVerificationError,
} from "@postyard-mail/sdk";
import {
  type Adapter,
  type AdapterPostableMessage,
  type Attachment,
  type ChatInstance,
  ConsoleLogger,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  type Logger,
  Message,
  type MessageSubject,
  NotImplementedError,
  type RawMessage,
  type StreamChunk,
  type ThreadInfo,
  type WebhookOptions,
} from "chat";
import { htmlToText, PostyardFormatConverter } from "./format.js";
import type {
  Credential,
  DraftReason,
  PostyardAdapterConfig,
  PostyardMode,
  PostyardRawMessage,
  PostyardThreadId,
} from "./types.js";

export { PostyardFormatConverter } from "./format.js";
export type * from "./types.js";

const NAME = "postyard";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Postyard gives up on a delivery after 10 seconds and tries again a minute later. */
const DURING_WEBHOOK = { maxRetries: 0, timeoutMs: 4_000 };
const MAX_STREAM_CHARS = 256 * 1024;
const MAX_BODY_CHARS = 100_000;
const DAY_MS = 24 * 60 * 60_000;
/** Answering these can only bounce or start a loop. */
const AUTOMATED = /^(mailer-daemon|postmaster)([-+._=@]|$)|(^|[-+._])(no|do[-._]?not)[-._]?reply\d*([-+._=@]|$)/i;

type Email = Extract<PostyardRawMessage, { type: "email" }>;

export class PostyardAdapter implements Adapter<PostyardThreadId, PostyardRawMessage> {
  readonly name = NAME;
  readonly userName: string;
  /** Whether posting saves a draft or sends. */
  readonly mode: PostyardMode;

  // Private fields, so that logging an adapter never prints a secret.
  readonly #apiKey: Credential;
  readonly #webhookSecret: Credential | undefined;
  readonly #config: Pick<PostyardAdapterConfig, "baseUrl" | "fetch" | "includeJunk" | "replyAll">;
  readonly #maxSendsPerThread: number;
  readonly #mailboxIds: ReadonlySet<string> | undefined;
  readonly #formatter = new PostyardFormatConverter();
  readonly #ownLogger: boolean;
  #logger: Logger;
  #chat: ChatInstance | undefined;

  constructor(config: PostyardAdapterConfig = {}) {
    const apiKey = config.apiKey ?? process.env.POSTYARD_API_KEY;
    if (!apiKey) throw new ValidationError(NAME, "Pass apiKey or set POSTYARD_API_KEY");
    const mode = config.mode ?? "draft";
    if (mode !== "draft" && mode !== "send") throw new ValidationError(NAME, 'mode must be "draft" or "send"');
    // An empty list is a mistake, and must not mean every mailbox.
    if (config.mailboxIds && !(config.mailboxIds.length > 0 && config.mailboxIds.every((id) => UUID.test(id)))) {
      throw new ValidationError(NAME, "mailboxIds must be one or more mailbox ids");
    }
    const maxSendsPerThread = config.maxSendsPerThread ?? 10;
    if (!Number.isInteger(maxSendsPerThread) || maxSendsPerThread < 1) {
      throw new ValidationError(NAME, "maxSendsPerThread must be a whole number, 1 or more");
    }
    this.mode = mode;
    this.#maxSendsPerThread = maxSendsPerThread;
    this.userName = config.userName ?? NAME;
    this.#apiKey = apiKey;
    this.#webhookSecret = config.webhookSecret ?? process.env.POSTYARD_WEBHOOK_SECRET;
    this.#config = config;
    this.#mailboxIds = config.mailboxIds && new Set(config.mailboxIds);
    this.#logger = config.logger ?? new ConsoleLogger("info").child(NAME);
    this.#ownLogger = config.logger !== undefined;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.#chat = chat;
    if (!this.#ownLogger) this.#logger = chat.getLogger(NAME);
  }

  encodeThreadId({ mailboxId, conversationId }: PostyardThreadId): string {
    return `${NAME}:${mailboxId}:${conversationId}`;
  }

  decodeThreadId(threadId: string): PostyardThreadId {
    const [name, mailboxId = "", conversationId = "", ...rest] = threadId.split(":");
    if (name !== NAME || !UUID.test(mailboxId) || !UUID.test(conversationId) || rest.length > 0) {
      throw new ValidationError(NAME, "Not a Postyard thread id");
    }
    if (!this.#reaches(mailboxId)) throw new ValidationError(NAME, "The thread is in another mailbox");
    return { mailboxId, conversationId };
  }

  channelIdFromThreadId(threadId: string): string {
    return `${NAME}:${this.decodeThreadId(threadId).mailboxId}`;
  }

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const chat = this.#chat;
    if (!chat) throw new ValidationError(NAME, "Initialize Chat before handling webhooks");
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const secret = await resolve(this.#webhookSecret);
    if (!secret) throw new ValidationError(NAME, "Pass webhookSecret or set POSTYARD_WEBHOOK_SECRET");

    let event: WebhookEvent;
    try {
      event = await verifyWebhook(await request.arrayBuffer(), request.headers, secret);
    } catch (error) {
      if (error instanceof WebhookVerificationError) return new Response("Invalid signature", { status: 401 });
      throw error;
    }
    const { mailbox_id: mailboxId, message_id: messageId } = event.data ?? {};
    if (event.type !== "message.received" || !isId(mailboxId) || !isId(messageId) || !this.#reaches(mailboxId)) {
      return new Response(null, { status: 200 });
    }

    let email: Email;
    try {
      email = await this.#call((client) => load(client, messageId), DURING_WEBHOOK);
    } catch (error) {
      // Gone, or not for this API key: trying again would not help.
      if (error instanceof ResourceNotFoundError) return new Response(null, { status: 200 });
      this.#logger.error("Could not read an incoming email; Postyard delivers it again", {
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return new Response("Could not read the email", { status: 503 });
    }
    const { direction, folder, is_handled, mailbox_id } = email.message;
    const wanted = folder !== "trash" && (folder !== "junk" || this.#config.includeJunk === true);
    const person = !email.fromSelf && !isAutomated(email.message.from);
    // The message may have moved since the event. One that is handled needs no answer.
    if (direction === "inbound" && wanted && !is_handled && person && this.#reaches(mailbox_id)) {
      const message = this.parseMessage(email);
      message.isMention = true;
      void chat.processMessage(this, message.threadId, message, options);
    }
    return new Response(null, { status: 200 });
  }

  parseMessage(raw: PostyardRawMessage): Message<PostyardRawMessage> {
    if (raw.type === "send") throw new ValidationError(NAME, "A send is not a message; fetch the thread instead");
    const { message } = raw;
    const address = (message.from ?? "unknown").toLowerCase();
    const inbound = message.direction === "inbound";
    const body = raw.type === "email" ? raw.text : message.preview;
    return new Message<PostyardRawMessage>({
      id: message.id,
      threadId: this.encodeThreadId({ mailboxId: message.mailbox_id, conversationId: message.conversation_id }),
      text: body,
      formatted: this.#formatter.toAst(body),
      raw,
      author: {
        userId: address,
        userName: address,
        fullName: message.from_name || address,
        ...(message.from ? { email: message.from } : {}),
        // The mailbox is the bot's identity; `drafted_by` says which of its mail an agent wrote.
        isMe: !inbound || (raw.type === "email" && raw.fromSelf),
        isBot: inbound ? "unknown" : message.drafted_by != null,
      },
      metadata: { dateSent: new Date(message.received_at), edited: false },
      attachments:
        raw.type === "email"
          ? raw.attachments.map((file) =>
              this.rehydrateAttachment({
                type: attachmentType(file.content_type),
                mimeType: file.content_type,
                ...(file.name ? { name: file.name } : {}),
                size: file.size,
                fetchMetadata: { messageId: message.id, attachmentId: file.id },
              }),
            )
          : [],
    });
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const { messageId, attachmentId } = attachment.fetchMetadata ?? {};
    if (!messageId || !attachmentId) return attachment;
    const fetchData = async () => {
      const blob = await this.#call((client) => client.messages.getAttachment(messageId, attachmentId));
      return Buffer.from(await blob.arrayBuffer());
    };
    return { ...attachment, fetchData };
  }

  async fetchSubject(raw: PostyardRawMessage): Promise<MessageSubject | null> {
    if (raw.type === "send") return null;
    return { id: raw.message.conversation_id, type: "email", title: raw.message.subject, raw };
  }

  /** Answers the newest incoming email of the thread. Use `reply` for a certain one. */
  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
    options?: { signal?: AbortSignal },
  ): Promise<RawMessage<PostyardRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const messages = await this.#messages(thread);
    const target = messages.findLast((m) => m.direction === "inbound");
    if (!target) throw new ValidationError(NAME, "The thread has no incoming email to answer");
    return this.#answer(thread, target, messages, message, options?.signal);
  }

  async reply(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<PostyardRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const messages = await this.#messages(thread);
    const target = messages.find((m) => m.id === messageId);
    if (target?.direction !== "inbound") throw new ValidationError(NAME, "Not an incoming email of this thread");
    return this.#answer(thread, target, messages, message);
  }

  /** An email has no live edits: the stream becomes one draft, or one reply. */
  async stream(
    threadId: string,
    chunks: AsyncIterable<string | StreamChunk>,
    options?: { signal?: AbortSignal },
  ): Promise<RawMessage<PostyardRawMessage>> {
    let markdown = "";
    for await (const chunk of chunks) {
      options?.signal?.throwIfAborted();
      if (typeof chunk === "string") markdown += chunk;
      else if (chunk.type === "markdown_text") markdown += chunk.text;
      if (markdown.length > MAX_STREAM_CHARS) throw new ValidationError(NAME, "The streamed email is too long");
    }
    options?.signal?.throwIfAborted();
    return this.postMessage(threadId, { markdown }, options);
  }

  async fetchMessages(
    threadId: string,
    { cursor, direction = "backward", limit = 20 }: FetchOptions = {},
  ): Promise<FetchResult<PostyardRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const all = await this.#messages(thread);
    const own = await this.#call(ownAddresses);
    const size = Math.min(Math.max(Math.trunc(limit), 1), 100);
    const at = cursor === undefined ? -1 : all.findIndex((m) => m.id === cursor);
    if (cursor !== undefined && at === -1) throw new ValidationError(NAME, "The cursor's email is gone");
    const forward = direction === "forward";
    const end = forward ? Math.min(at + 1 + size, all.length) : cursor === undefined ? all.length : at;
    const start = forward ? at + 1 : Math.max(end - size, 0);
    const messages: Message<PostyardRawMessage>[] = [];
    // A few at a time: the API allows 20 requests a second.
    for (let i = start; i < end; i += 5) {
      const ids = all.slice(i, Math.min(i + 5, end)).map((m) => m.id);
      const emails = await Promise.all(ids.map((id) => this.#call((client) => load(client, id, own))));
      messages.push(...emails.map((email) => this.parseMessage(email)));
    }
    const more = forward ? end < all.length : start > 0;
    const next = (forward ? messages.at(-1) : messages[0])?.id;
    return more && next ? { messages, nextCursor: next } : { messages };
  }

  async fetchMessage(threadId: string, messageId: string): Promise<Message<PostyardRawMessage> | null> {
    const thread = this.decodeThreadId(threadId);
    const known = (await this.#messages(thread)).some((m) => m.id === messageId);
    return known ? this.parseMessage(await this.#call((client) => load(client, messageId))) : null;
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const thread = this.decodeThreadId(threadId);
    const { conversation } = await this.#call((client) => client.conversations.get(thread.conversationId));
    if (conversation.mailbox_id !== thread.mailboxId) throw new ResourceNotFoundError(NAME, "thread", threadId);
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      channelName: conversation.mailbox_address,
      isDM: false,
      metadata: { subject: conversation.subject, participants: conversation.participants },
    };
  }

  /** Marks the email as dealt with, so that a repeated delivery is not handed over again. */
  async markHandled(messageId: string, handled = true): Promise<void> {
    await this.#call((client) => client.messages.setHandled(messageId, handled));
  }

  async markAsRead(threadId: string, messageId: string): Promise<void> {
    this.decodeThreadId(threadId);
    await this.#call((client) => client.messages.setRead(messageId, true));
  }

  renderFormatted(content: FormattedContent): string {
    return this.#formatter.fromAst(content);
  }

  async startTyping(): Promise<void> {}

  async editMessage(): Promise<RawMessage<PostyardRawMessage>> {
    throw unsupported("editMessage");
  }

  async deleteMessage(): Promise<void> {
    throw unsupported("deleteMessage");
  }

  async addReaction(): Promise<void> {
    throw unsupported("addReaction");
  }

  async removeReaction(): Promise<void> {
    throw unsupported("removeReaction");
  }

  #reaches(mailboxId: string): boolean {
    return this.#mailboxIds === undefined || this.#mailboxIds.has(mailboxId);
  }

  /** The conversation's mail, oldest first. Drafts are unsent, so they are not part of it. */
  async #messages(thread: PostyardThreadId): Promise<MessageView[]> {
    const { conversation, messages } = await this.#call((client) => client.conversations.get(thread.conversationId));
    if (conversation.mailbox_id !== thread.mailboxId) {
      throw new ResourceNotFoundError(NAME, "thread", this.encodeThreadId(thread));
    }
    const hidden = this.#config.includeJunk === true ? ["trash"] : ["trash", "junk"];
    return messages.filter((m) => m.direction !== "draft" && !hidden.includes(m.folder));
  }

  /** Why this answer may not be sent without a person, if so. */
  async #heldBack(client: Postyard, target: MessageView, messages: MessageView[]): Promise<DraftReason | undefined> {
    const from = normal(target.from ?? "");
    if (isAutomated(from)) return "automated_sender";
    // Postyard answers Reply-To, which the sender chooses: several addresses, or someone else's.
    if (target.reply_to.some((address) => normal(address) !== from)) return "reply_to";
    if ((await ownAddresses(client)).has(from)) return "own_address";
    const since = Date.now() - DAY_MS;
    const sent = messages.filter((m) => m.direction === "outbound" && Date.parse(m.received_at) > since);
    return sent.length >= this.#maxSendsPerThread ? "thread_limit" : undefined;
  }

  async #answer(
    thread: PostyardThreadId,
    target: MessageView,
    messages: MessageView[],
    message: AdapterPostableMessage,
    signal?: AbortSignal,
  ): Promise<RawMessage<PostyardRawMessage>> {
    if (typeof message !== "string" && "attachments" in message && message.attachments?.length) {
      throw new ValidationError(NAME, "Pass files with their data: attachments are not supported");
    }
    const { text, html } = this.#formatter.renderEmail(message);
    const files: File[] = [];
    for (const { data, filename: name, mimeType: type = "application/octet-stream" } of extractFiles(message)) {
      files.push({ name, type, bytes: new Uint8Array((await toBuffer(data, { platform: NAME }))!) });
    }
    if (!text.trim() && files.length === 0) throw new ValidationError(NAME, "The reply is empty");
    const threadId = this.encodeThreadId(thread);
    return this.#call(async (client) => {
      const upload = async () => {
        const attachments = [];
        for (const { name, type, bytes } of files) {
          attachments.push(
            await client.drafts.uploadAttachment(thread.mailboxId, new Blob([bytes], { type }), name, { signal }),
          );
        }
        return attachments;
      };
      const replyAll = this.#config.replyAll === true;
      const input: ReplyInput = { text, html: html ?? null, reply_all: replyAll };
      const reason = this.mode === "send" ? await this.#heldBack(client, target, messages) : undefined;
      // Anything but "send" ends here, at a route that cannot send.
      if (this.mode !== "send" || reason) {
        if (reason) this.#logger.warn("Saved a draft instead of sending the reply", { threadId, messageId: target.id, reason });
        const draft = await client.drafts.createReply(target.id, { ...input, attachments: await upload() }, { signal });
        return { id: draft.id, threadId, raw: { type: "draft", message: draft, ...(reason ? { reason } : {}) } };
      }
      // To the checked sender only, also when the email's From has several addresses.
      if (!replyAll && target.from) input.override_to = [target.from];
      const idempotencyKey = await replyKey(target.id, input, files);
      const reply = { ...input, attachments: await upload() };
      const send = await client.messages.reply(target.id, reply, { idempotencyKey, signal }).catch((error: unknown) => {
        if (files.length > 0 && error instanceof PostyardApiError && error.code === "idempotency_key_reused") {
          throw new ValidationError(NAME, "This reply was tried before: look in the Sent folder before you send it again");
        }
        throw error;
      });
      return { id: send.id, threadId, raw: { type: "send", send } };
    });
  }

  /** Runs a call with a fresh client, so that the API key is resolved each time. */
  async #call<T>(run: (client: Postyard) => Promise<T>, limits: Partial<PostyardOptions> = {}): Promise<T> {
    const apiKey = await resolve(this.#apiKey);
    if (!apiKey) throw new AuthenticationError(NAME, "The Postyard API key is empty");
    try {
      const { baseUrl, fetch } = this.#config;
      return await run(new Postyard({ apiKey, baseUrl, fetch, ...limits }));
    } catch (error) {
      throw adapterError(error);
    }
  }
}

export function createPostyardAdapter(config: PostyardAdapterConfig = {}): PostyardAdapter {
  return new PostyardAdapter(config);
}

interface File {
  name: string;
  type: string;
  bytes: Uint8Array<ArrayBuffer>;
}

async function load(client: Postyard, messageId: string, known?: ReadonlySet<string>): Promise<Email> {
  const detail = await client.messages.get(messageId);
  const { message, attachments } = detail;
  const own = known ?? (await ownAddresses(client));
  return {
    type: "email",
    message,
    attachments,
    replyTo: message.reply_to,
    fromSelf: own.has(normal(message.from ?? "")),
    text: bodyText(detail).slice(0, MAX_BODY_CHARS),
  };
}

/** Of every mailbox the key reaches: two bots behind one key must not answer each other. */
async function ownAddresses(client: Postyard): Promise<Set<string>> {
  const { data } = await client.mailboxes.list();
  return new Set(data.flatMap(({ address, aliases }) => [address, ...aliases]).map(normal));
}

function normal(address: string): string {
  return address.trim().toLowerCase();
}

/** Also without a sender, since nobody can be answered. */
function isAutomated(from: string | null | undefined): boolean {
  return !from || AUTOMATED.test(from);
}

function bodyText({ text, text_is_preview, html, message }: MessageDetail): string {
  if (text && !text_is_preview) return text;
  return (html && htmlToText(html)) || text || message.preview;
}

/** The same reply to the same email has the same key. Files count by what they hold: an upload's id is new each time. */
async function replyKey(targetId: string, input: ReplyInput, files: File[]): Promise<string> {
  const contents = [];
  for (const { name, type, bytes } of files) contents.push([name, type, await sha256(bytes)]);
  return `chat-sdk-${await sha256(new TextEncoder().encode(JSON.stringify([targetId, input, contents])))}`;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
}

async function resolve(credential: Credential | undefined): Promise<string | undefined> {
  return (typeof credential === "function" ? await credential() : credential)?.trim();
}

function isId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function attachmentType(contentType: string): Attachment["type"] {
  const kind = contentType.split("/")[0];
  return kind === "image" || kind === "video" || kind === "audio" ? kind : "file";
}

function unsupported(method: string): NotImplementedError {
  return new NotImplementedError(`Email does not support ${method}`, method);
}

function adapterError(error: unknown): unknown {
  if (!(error instanceof PostyardError)) return error;
  if (!(error instanceof PostyardApiError)) return new NetworkError(NAME, error.message, error);
  // An earlier try with the same key is still running: the reply may have gone out.
  if (error.code === "idempotency_in_flight") return new NetworkError(NAME, error.message, error);
  switch (error.status) {
    case 401:
      return new AuthenticationError(NAME, error.message);
    case 403:
      return new PermissionError(NAME, `do this (${error.message})`);
    case 404:
      return new ResourceNotFoundError(NAME, "resource");
    case 429:
      return new AdapterRateLimitError(NAME, error.retryAfter ?? undefined);
    case 400:
    case 409:
    case 422:
      return new ValidationError(NAME, `${error.message} (${error.code})`);
    default:
      return new NetworkError(NAME, error.message, error);
  }
}
