// A stand-in for Postyard's API on this machine, and a signer for its webhooks.
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";

export const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
export const MAILBOX = "11111111-1111-4111-8111-111111111111";
export const CONVERSATION = "22222222-2222-4222-8222-222222222222";
export const FIRST = "33333333-3333-4333-8333-333333333331";
export const SENT = "33333333-3333-4333-8333-333333333332";
export const DRAFT = "33333333-3333-4333-8333-333333333333";
export const LATEST = "33333333-3333-4333-8333-333333333334";
const OWN = "support@example.com";
/** Another mailbox the key reaches. */
export const SALES = "sales@example.com";

function message(id, fields) {
  return {
    id, conversation_id: CONVERSATION, mailbox_id: MAILBOX, direction: "inbound", folder: "inbox",
    from: "ada@example.org", from_name: "Ada", to: [OWN], cc: [], reply_to: [], subject: "Order 7", preview: "Where",
    received_at: "2026-01-05T10:00:00Z", is_read: false, is_handled: false, has_attachments: false,
    attachment_count: 0, ...fields,
  };
}

export async function mockApi() {
  const messages = new Map(
    [
      message(FIRST, {}),
      message(SENT, { direction: "outbound", folder: "sent", from: OWN }),
      message(DRAFT, { direction: "draft", folder: "drafts", from: OWN }),
      message(LATEST, { from: "bob@example.org", from_name: null }),
    ].map((m) => [m.id, m]),
  );
  const calls = [];
  const state = { calls, messages, fail: null };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const call = `${req.method} ${req.url}`;
    const json = req.headers["content-type"] === "application/json";
    calls.push({ call, key: req.headers["idempotency-key"], auth: req.headers.authorization, body: json ? JSON.parse(body) : body });
    const answer = (status, json) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    };
    const error = (status, code) => answer(status, { error: { code, message: code, request_id: "r" } });
    if (state.fail) return error(...state.fail);
    if (call === "GET /v1/mailboxes") {
      return answer(200, { data: [{ id: MAILBOX, address: OWN, aliases: ["Help@example.com"] }, { id: randomUUID(), address: SALES, aliases: [] }] });
    }
    if (call === `POST /v1/mailboxes/${MAILBOX}/attachments`) {
      return answer(201, { id: randomUUID(), name: "a.txt", content_type: "text/plain" });
    }
    if (call === `GET /v1/conversations/${CONVERSATION}`) {
      const conversation = { id: CONVERSATION, mailbox_id: MAILBOX, mailbox_address: OWN, subject: "Order 7", participants: [] };
      return answer(200, { conversation, messages: [...messages.values()] });
    }
    const [, id, action] = /^\/v1\/messages\/([^/]+)(?:\/(.+))?$/.exec(req.url) ?? [];
    const found = messages.get(id);
    if (!found) return error(404, "not_found");
    if (!action) return answer(200, { message: found, text: `Body of ${found.from}`, html: null, attachments: [] });
    if (action === "reply-drafts") return answer(201, message(randomUUID(), { direction: "draft", folder: "drafts", from: OWN }));
    if (action === "reply") return answer(200, { id: randomUUID(), mailbox_id: MAILBOX, subject: "Re: Order 7", recipients: [] });
    return error(404, "not_found");
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  state.baseUrl = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise((done) => server.close(done));
  state.writes = () => calls.filter(({ call }) => !call.startsWith("GET ")).map(({ call }) => call);
  return state;
}

/** A delivery of `message.received`, signed the way Postyard signs. */
export function delivery({ messageId = LATEST, secret = SECRET, age = 0, type = "message.received", tamper = false, mailbox = MAILBOX } = {}) {
  const id = `evt-${randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000) - age);
  const data = { message_id: messageId, conversation_id: CONVERSATION, mailbox_id: mailbox };
  const body = JSON.stringify({ id, type, created_at: new Date().toISOString(), organization_id: randomUUID(), data });
  const mac = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${timestamp}.${body}`);
  return new Request("https://app.example/api/webhooks/postyard", {
    method: "POST",
    headers: { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${mac.digest("base64")}` },
    body: tamper ? body.replace(MAILBOX, randomUUID()) : body,
  });
}
