import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, ConsoleLogger } from "chat";
import { htmlToText, toHtml } from "../dist/format.js";
import { createPostyardAdapter } from "../dist/index.js";
import { CONVERSATION, delivery, DRAFT, FIRST, LATEST, MAILBOX, mockApi, SALES, SECRET, SENT } from "./mock.mjs";

const THREAD = `postyard:${MAILBOX}:${CONVERSATION}`;
let api;
beforeEach(async () => void (api = await mockApi()));
afterEach(() => api.close());

function setup(config = {}, onMessage = (thread) => thread.post({ markdown: "**Hello**" })) {
  const adapter = createPostyardAdapter({ apiKey: "py_live_test", webhookSecret: SECRET, baseUrl: api.baseUrl, ...config });
  const bot = new Chat({ userName: "bot", adapters: { postyard: adapter }, state: createMemoryState(), logger: "silent" });
  const seen = [];
  bot.onNewMention(async (thread, message) => {
    seen.push(message);
    await onMessage(thread, message);
  });
  const deliver = async (options) => {
    const tasks = [];
    const response = await bot.webhooks.postyard(delivery(options), { waitUntil: (task) => tasks.push(task) });
    await Promise.all(tasks);
    return response.status;
  };
  return { adapter, bot, seen, deliver };
}

test("by default a signed email becomes a reply draft in its thread, and nothing is sent", async () => {
  const { adapter, seen, deliver } = setup();
  assert.equal(await deliver(), 200);
  assert.equal(adapter.mode, "draft");
  assert.deepEqual([seen[0].threadId, seen[0].text, seen[0].author.email], [THREAD, "Body of bob@example.org", "bob@example.org"]);
  assert.deepEqual(api.writes(), [`POST /v1/messages/${LATEST}/reply-drafts`]);
  const { body, auth } = api.calls.at(-1);
  assert.deepEqual(body, { text: "**Hello**", html: "<p><strong>Hello</strong></p>", reply_all: false, attachments: [] });
  assert.equal(auth, "Bearer py_live_test");
});

test("a wrong secret, a changed body, a stale or a missing signature is 401 and calls nothing", async () => {
  const { bot, seen, deliver } = setup();
  assert.equal(await deliver({ secret: "whsec_c2Vjb25kLXNlY3JldC1mb3ItdGVzdHM=" }), 401);
  assert.equal(await deliver({ tamper: true }), 401);
  assert.equal(await deliver({ age: 301 }), 401);
  assert.equal(await deliver({ age: -301 }), 401);
  const unsigned = new Request("https://app.example/", { method: "POST", body: await delivery().text() });
  assert.equal((await bot.webhooks.postyard(unsigned)).status, 401);
  assert.equal((await bot.webhooks.postyard(new Request("https://app.example/"))).status, 405);
  assert.deepEqual([seen.length, api.calls.length], [0, 0]);
});

test("what needs no answer is acknowledged and not handed over; a failed read is delivered again", async () => {
  const { seen, deliver } = setup({ mailboxIds: [MAILBOX] });
  assert.equal(await deliver({ type: "message.sent" }), 200);
  assert.equal(await deliver({ mailbox: randomUUID() }), 200);
  assert.equal(await deliver({ messageId: randomUUID() }), 200);
  const message = api.messages.get(LATEST);
  // Also from another mailbox of the key, and from senders that only answer automatically.
  const senders = ["help@example.com", "Sales@example.com", "MAILER-DAEMON@mx.example.org", "jobs-noreply@example.org", null];
  const others = [{ folder: "junk" }, { folder: "trash" }, { is_handled: true }, { direction: "outbound" }];
  for (const change of [...others, ...senders.map((from) => ({ from }))]) {
    api.messages.set(LATEST, { ...message, ...change });
    assert.equal(await deliver(), 200, JSON.stringify(change));
  }
  api.messages.set(LATEST, message);
  api.fail = [503, "unavailable"];
  assert.equal(await deliver(), 503);
  assert.equal(seen.length, 0);
  api.fail = null;
  assert.equal(await deliver(), 200);
  assert.equal(await deliver(), 200); // a repeat
  assert.equal(seen.length, 1);
});

test("mode send replies, with the same idempotency key for the same reply", async () => {
  const { adapter } = setup({ mode: "send", replyAll: true });
  await adapter.postMessage(THREAD, "Hi");
  await adapter.postMessage(THREAD, "Hi");
  await adapter.postMessage(THREAD, "Bye");
  assert.deepEqual(api.writes(), Array(3).fill(`POST /v1/messages/${LATEST}/reply`));
  const [a, b, c] = api.calls.filter(({ key }) => key).map(({ key }) => key);
  assert.ok(a === b && b !== c);
  assert.deepEqual(api.calls.at(-1).body, { text: "Bye", html: null, reply_all: true, attachments: [] });
  for (const mode of ["Send", "", true]) assert.throws(() => setup({ mode }), /mode must be/);
  assert.throws(() => setup({ mailboxIds: [] }), /mailboxIds/);
});

test("mode send saves a draft when a person has to look first", async () => {
  const { adapter } = setup({ mode: "send", maxSendsPerThread: 1, logger: new ConsoleLogger("silent") });
  const target = api.messages.get(LATEST);
  const sent = api.messages.get(SENT);
  const justNow = { received_at: new Date().toISOString() };
  for (const [reason, change, outbound] of [
    ["reply_to", { reply_to: ["mallory@example.net"] }],
    ["reply_to", { reply_to: [target.from, "mallory@example.net"] }],
    ["own_address", { from: SALES }],
    ["automated_sender", { from: "no-reply@example.org" }],
    ["thread_limit", {}, justNow],
  ]) {
    api.messages.set(LATEST, { ...target, ...change });
    api.messages.set(SENT, { ...sent, ...outbound });
    const { raw } = await adapter.postMessage(THREAD, "Hi");
    assert.deepEqual([raw.type, raw.reason], ["draft", reason]);
  }
  assert.deepEqual(new Set(api.writes()), new Set([`POST /v1/messages/${LATEST}/reply-drafts`]));
  // A Reply-To that is the sender changes nothing, and the reply goes to nobody else.
  api.messages.set(SENT, sent);
  api.messages.set(LATEST, { ...target, reply_to: ["Bob@example.org"] });
  assert.equal((await adapter.postMessage(THREAD, "Hi")).raw.type, "send");
  assert.deepEqual(api.calls.at(-1).body.override_to, ["bob@example.org"]);
  assert.throws(() => setup({ maxSendsPerThread: 0 }), /maxSendsPerThread/);
});

test("the same reply with the same files has the same idempotency key", async () => {
  const { adapter } = setup({ mode: "send" });
  const post = async (bytes, filename = "a.txt", mimeType = "text/plain") => {
    await adapter.postMessage(THREAD, { raw: "Hi", files: [{ data: Buffer.from(bytes), filename, mimeType }] });
    return api.calls.at(-1).key;
  };
  const first = await post("one");
  assert.equal(await post("one"), first);
  const uploads = api.calls.filter(({ key }) => key).map(({ body }) => body.attachments[0].id);
  assert.notEqual(uploads[0], uploads[1]);
  const others = [await post("two"), await post("one", "b.txt"), await post("one", "a.txt", "text/html")];
  assert.equal(new Set([first, ...others]).size, 4);
});

test("credentials are resolved for every call", async () => {
  let keys = 0;
  let secrets = 0;
  const { deliver } = setup({ apiKey: async () => `py_live_${++keys}`, webhookSecret: () => (++secrets, SECRET) });
  await deliver();
  await deliver({ messageId: FIRST });
  assert.equal(secrets, 2);
  const used = new Set(api.calls.map(({ auth }) => auth));
  assert.equal(used.size, keys);
  assert.ok(keys >= 4);
});

test("reply answers the given email; streams become one draft; drafts are not history", async () => {
  const { adapter, seen, deliver } = setup({}, (thread, message) => thread.reply(message, "Pinned"));
  await deliver({ messageId: FIRST });
  assert.equal(seen[0].id, FIRST);
  assert.deepEqual(api.writes(), [`POST /v1/messages/${FIRST}/reply-drafts`]);
  for (const id of [SENT, DRAFT, randomUUID()]) await assert.rejects(adapter.reply(THREAD, id, "x"), /incoming email/);
  async function* chunks() {
    yield "Hel";
    yield { type: "markdown_text", text: "lo" };
    yield { type: "task_update", id: "t", title: "t", status: "complete" };
  }
  await adapter.stream(THREAD, chunks());
  assert.equal(api.calls.at(-1).body.text, "Hello");
  await assert.rejects(adapter.postMessage(THREAD, "  "), /empty/);

  const page = await adapter.fetchMessages(THREAD, { limit: 2 });
  assert.deepEqual(page.messages.map((m) => [m.id, m.author.isMe]), [[SENT, true], [LATEST, false]]);
  const older = await adapter.fetchMessages(THREAD, { limit: 2, cursor: page.nextCursor });
  assert.deepEqual(older.messages.map((m) => m.id), [FIRST]);
  assert.equal(older.nextCursor, undefined);
  assert.equal(await adapter.fetchMessage(THREAD, DRAFT), null);
});

test("thread ids round-trip, and others are refused", () => {
  const { adapter } = setup({ mailboxIds: [MAILBOX] });
  assert.equal(adapter.encodeThreadId(adapter.decodeThreadId(THREAD)), THREAD);
  assert.equal(adapter.channelIdFromThreadId(THREAD), `postyard:${MAILBOX}`);
  for (const id of ["postyard:x:y", `slack:${MAILBOX}:${CONVERSATION}`, `${THREAD}:z`, THREAD.replace(MAILBOX, randomUUID())]) {
    assert.throws(() => adapter.decodeThreadId(id));
  }
});

test("HTML in and out", () => {
  const html = "<head><title>T</title><style>p{}</style></head><!-- x --><p>Hi&nbsp;<b>Ada</b> &lt;3</p><script>evil()</script><div>Bye &#8364;</div>";
  assert.equal(htmlToText(html), "Hi Ada <3\n\nBye €");
  assert.equal(htmlToText(`${"İ".repeat(40)}<script>evil()</script>ok`), `${"İ".repeat(40)}ok`);
  const started = performance.now();
  htmlToText("<style".repeat(200_000) + "<!--".repeat(200_000));
  assert.ok(performance.now() - started < 2_000);
  const link = (url) => ({ type: "link", url, children: [{ type: "text", value: "a<b" }] });
  assert.equal(toHtml(link('https://x.example/"')), '<a href="https://x.example/&#34;">a&#60;b</a>');
  assert.equal(toHtml(link("javascript:alert(1)")), "a&#60;b");
  assert.equal(toHtml({ type: "html", value: "<img src=x>" }), "&#60;img src=x&#62;");
});
