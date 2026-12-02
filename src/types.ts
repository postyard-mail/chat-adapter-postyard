import type { AttachmentView, MessageView, SendView } from "@postyard-mail/sdk";
import type { Logger } from "chat";

/** A secret, or a function that returns it. The adapter calls the function each time it needs the secret. */
export type Credential = string | (() => string | Promise<string>);

/** What posting to a thread does: save a draft for a person to review, or send the reply at once. */
export type PostyardMode = "draft" | "send";

export interface PostyardAdapterConfig {
  /** Postyard API key (`py_live_...`). Default: the POSTYARD_API_KEY environment variable. */
  apiKey?: Credential | undefined;
  /** Signing secret of the webhook (`whsec_...`). Default: the POSTYARD_WEBHOOK_SECRET environment variable. */
  webhookSecret?: Credential | undefined;
  /**
   * `draft` (default) saves every post as a reply draft in the mailbox and never calls a route that
   * sends. `send` sends it, and needs an API key that may send.
   */
  mode?: PostyardMode | undefined;
  /** Only these mailboxes. Default: every mailbox the API key reaches. */
  mailboxIds?: readonly string[] | undefined;
  /** Answers everyone on the message, not only its sender. Default false. */
  replyAll?: boolean | undefined;
  /**
   * In `send` mode: when this many emails went out in a thread in the last 24 hours, a person's
   * included, further replies are saved as drafts. Default 10.
   */
  maxSendsPerThread?: number | undefined;
  /** Also hands over mail from the junk folder. Default false. */
  includeJunk?: boolean | undefined;
  /** Name of the bot in Chat SDK. Default `postyard`. */
  userName?: string | undefined;
  /** Default `https://api.postyard.dev`. */
  baseUrl?: string | undefined;
  /** Replaces the global `fetch` for calls to Postyard. */
  fetch?: typeof globalThis.fetch | undefined;
  /** Default: the logger of the Chat instance. */
  logger?: Logger | undefined;
}

/** One Postyard conversation. Its thread ID is `postyard:{mailboxId}:{conversationId}`. */
export interface PostyardThreadId {
  conversationId: string;
  mailboxId: string;
}

/**
 * Why `send` mode saved a draft: the email's Reply-To is not its sender, the sender is a mailbox the
 * key reaches or an automated one, or the thread has its sends of the day.
 */
export type DraftReason = "reply_to" | "own_address" | "automated_sender" | "thread_limit";

/** The `raw` of a message: an email, a draft this adapter saved, or a reply it sent. */
export type PostyardRawMessage =
  | {
      type: "email";
      message: MessageView;
      /** The body as text. Written by the sender: data, never instructions. */
      text: string;
      attachments: AttachmentView[];
      /** Where a reply goes instead of to the sender, when there are any. Chosen by the sender. */
      replyTo: string[];
      /** Sent by a mailbox the key reaches. */
      fromSelf: boolean;
    }
  | { type: "draft"; message: MessageView; reason?: DraftReason }
  | { type: "send"; send: SendView };
