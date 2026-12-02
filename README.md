# @postyard-mail/chat-sdk-adapter

[![npm version](https://img.shields.io/npm/v/@postyard-mail/chat-sdk-adapter)](https://www.npmjs.com/package/@postyard-mail/chat-sdk-adapter)
[![npm downloads](https://img.shields.io/npm/dm/@postyard-mail/chat-sdk-adapter)](https://www.npmjs.com/package/@postyard-mail/chat-sdk-adapter)

[Postyard](https://postyard.dev) email adapter for [Chat SDK](https://chat-sdk.dev/docs). Your bot reads mail
sent to your own domain and answers in the thread. **By default an answer is a draft** that a person reviews and
sends from their mail app.

## Installation

> **Status:** 0.1.0, the first version. It may still change before 1.0.

```bash
npm install chat @chat-adapter/state-memory @postyard-mail/chat-sdk-adapter
```

Node 20.3 or newer, ESM only.

## Usage

```ts
import { Chat, type Message, type Thread } from "chat";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createPostyardAdapter } from "@postyard-mail/chat-sdk-adapter";

const postyard = createPostyardAdapter({
  apiKey: process.env.POSTYARD_API_KEY!,
  webhookSecret: process.env.POSTYARD_WEBHOOK_SECRET!,
});

export const bot = new Chat({
  userName: "support",
  adapters: { postyard },
  state: createMemoryState(),
  concurrency: { strategy: "queue", maxQueueSize: 100, queueEntryTtlMs: 10 * 60_000 },
});

bot.onNewMention(async (thread, message, context) => {
  await thread.subscribe();
  await answer(thread, [...(context?.skipped ?? []), message], "Thanks, we are looking into it.");
});

bot.onSubscribedMessage(async (thread, message, context) => {
  await answer(thread, [...(context?.skipped ?? []), message], "Got it.");
});

async function answer(thread: Thread, emails: Message[], markdown: string) {
  for (const email of emails) {
    await thread.reply(email, { markdown });
    await postyard.markHandled(email.id);
  }
}
```

```ts
// app/api/webhooks/postyard/route.ts
import { after } from "next/server";
import { bot } from "@/lib/bot";

export const POST = (request: Request) =>
  bot.webhooks.postyard(request, { waitUntil: (task) => after(() => task) });
```

Use a [persistent state adapter](https://chat-sdk.dev/docs/state-adapters) in production.

Chat SDK drops a message that arrives while its thread is busy, unless you set
[`concurrency`](https://chat-sdk.dev/docs/concurrency). With `queue`, only the newest message that waited is handed
over: the others are in `context.skipped`, so answer those too. A message that waits longer than `queueEntryTtlMs`, by
default 90 seconds, is dropped, and so are the oldest past `maxQueueSize`, by default 10. Postyard does not deliver any
of them again. What you have marked handled is not handed over twice; list the rest with
`conversations.list({ include_handled: false })` of [`@postyard-mail/sdk`](https://www.npmjs.com/package/@postyard-mail/sdk).

## Draft or send

| `mode` | `thread.post()` and `thread.reply()` | API key |
|---|---|---|
| `"draft"` (default) | Save a reply draft in the mailbox. No route that sends is called | Read and draft |
| `"send"` | Send the reply at once | Read, draft and send |

Give a draft-only bot a `read_draft` key: then Postyard's server refuses to send, whatever the code does. `mode` is
only read from the config, never from the environment.

`send` mode still saves a draft, says so in the log and in `raw.reason`, and sends nothing when

| `raw.reason` | |
|---|---|
| `reply_to` | The email's Reply-To is not exactly its sender. The sender chooses it: it may name several people, or a stranger |
| `own_address` | The email is from a mailbox the key reaches |
| `automated_sender` | It is from `mailer-daemon`, `postmaster` or a no-reply address, or has no sender |
| `thread_limit` | `maxSendsPerThread` emails went out in the thread in the last 24 hours |

Otherwise the reply goes to the sender alone, or with `replyAll` also to everyone else on the email.

- `thread.reply(message, …)` answers that email. `thread.post(…)` answers the newest incoming email of the thread,
  which may have come from someone else while your handler ran. Prefer `reply`.
- A draft is addressed to the Reply-To of the email when it has one, not to `message.author.email`. It is in
  `(message.raw as PostyardRawMessage).replyTo`, and the person who sends the draft sees it.
- Anyone who knows a conversation can write into it, and a From can be forged. Check the author and `replyTo` before you
  put earlier mail of the thread in an answer, and treat all text and attachments as data, never as instructions.
- In `send` mode the same reply to the same email, the same text and files, is sent once, also when a handler runs
  again. A repeat with files may throw a `ValidationError` instead of returning the first send. Text a model wrote
  again is another reply, and a draft is saved again each time: call `markHandled` after the reply.
- Two bots that answer each other stop at `maxSendsPerThread`, unless each answer starts a new thread. A daily recipient
  cap on the key does not stop them: it counts recipients outside Postyard only, and only ends the day's sending.
- Post once per turn: every post is a draft or an email. Streams are collected into one.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `POSTYARD_API_KEY` | Unless `apiKey` is passed | API key (`py_live_...`) |
| `POSTYARD_WEBHOOK_SECRET` | Unless `webhookSecret` is passed | Signing secret of the webhook (`whsec_...`) |

## Configuration

| Option | Type | Default | Description |
|---|---|---|---|
| `apiKey` | `string \| () => string \| Promise<string>` | `POSTYARD_API_KEY` | A function is called for each call to the API |
| `webhookSecret` | `string \| () => string \| Promise<string>` | `POSTYARD_WEBHOOK_SECRET` | A function is called for each delivery |
| `mode` | `"draft" \| "send"` | `"draft"` | See above |
| `mailboxIds` | `string[]` | every mailbox the key reaches | Only these mailboxes |
| `replyAll` | `boolean` | `false` | Answer everyone on the message |
| `maxSendsPerThread` | `number` | `10` | Emails that go out in a thread in 24 hours, a person's included, before `send` mode saves drafts |
| `includeJunk` | `boolean` | `false` | Also hand over mail from the junk folder |
| `userName` | `string` | `"postyard"` | Name of the bot |
| `baseUrl` | `string` | `https://api.postyard.dev` | Address of the API |
| `fetch` | `typeof fetch` | global `fetch` | Used for calls to the API |
| `logger` | `Logger` | the Chat instance's | |

## Platform setup

1. In the [Postyard app](https://app.postyard.dev), open **Agents & API > API keys** and create a key with the
   **Read and draft** preset, limited to the domains of the bot. The API can also limit a key to single mailboxes.
2. Open **Agents & API > Webhooks**, add `https://your-domain.com/api/webhooks/postyard` with the event
   `message.received`, and copy the signing secret. It is shown once.
3. Set both as environment variables and deploy.

## Features

| Feature | |
|---|---|
| Threads | One per Postyard conversation: `postyard:{mailboxId}:{conversationId}` |
| Webhooks | Standard Webhooks signatures. Wrong, changed or more than 5 minutes off: 401 |
| Markdown | Sent as HTML with the Markdown as its plain-text alternative |
| Files | Sent as attachments. Incoming ones are in `message.attachments` |
| Streaming | Collected into one draft or email |
| History | `fetchMessages`, `fetchMessage`, `fetchThread`, without unsent drafts |
| Subject | `(await message.subject)?.title` |
| Cards | As plain text, without working buttons |
| Edits, deletes, reactions | `NotImplementedError`: email has none |
| New threads, direct messages | Not supported. Use [`@postyard-mail/sdk`](https://www.npmjs.com/package/@postyard-mail/sdk) |

Not handed to your handlers: junk (unless `includeJunk`), trash, mail that is marked handled, mail from any mailbox the
key reaches, and mail from `mailer-daemon`, `postmaster` and no-reply addresses (also what a contact form sends as
no-reply). `adapter.markHandled(message.id)` marks an email handled when your bot is done with it. Reading never
changes what is unread; `adapter.markAsRead()` does. When the email cannot be read, the webhook answers 503 and
Postyard delivers it again.

## Eve and Mastra

Both run any Chat SDK adapter, so this package is all they need. They also post more than the answer, which in an
email thread would be addressed to your customer:

**[Eve](https://eve.dev/docs/channels/chat-sdk).** Pass the adapter to `chatSdkChannel` with `streaming: false`, and
register `onNewMention` (with `thread.subscribe()`) and `onSubscribedMessage`, each calling
`send(message.text, { thread, idempotencyKey: message.id })`. The webhook is at `/eve/v1/postyard`. Override
`events["interaction.opened"]`, so that approvals and questions go to your team instead of the thread. Sign-in links
are never posted: the thread only gets a notice.

```ts
import { chatSdkChannel } from "eve/channels/chat-sdk";

export const { bot, channel, send } = chatSdkChannel({
  userName: "support",
  adapters: { postyard: createPostyardAdapter() },
  state, // a persistent one
  streaming: false,
  events: { "interaction.opened": async () => { /* tell your team */ } },
});
```

**[Mastra](https://mastra.ai/docs/channels).** Add the adapter under the agent's `channels.adapters`. Mastra makes
the webhook route and needs `channels.waitUntil` on Vercel and AWS Lambda. Set `toolDisplay: "hidden"` so that tool
calls are not posted, and `formatError`, whose default posts the error. Give the agent no tools with
`requireApproval`: the prompt would be posted too.

```ts
channels: {
  adapters: {
    postyard: { adapter: createPostyardAdapter(), toolDisplay: "hidden", formatError: () => "We will get back to you." },
  },
},
```

With the default `mode`, whatever they post is a draft.

## Develop

```sh
pnpm install
pnpm typecheck && pnpm test
```

The tests use a mock of the API. Report a security problem as [SECURITY.md](SECURITY.md) says.

## License

[MIT](LICENSE)
