# Postyard sample messages

The ids are made up; the shapes are those of the API.

## `message.received`

```json
{
  "id": "6f0f9a3e-7f0e-4a53-9b5e-2f6c8f1f2b10",
  "type": "message.received",
  "created_at": "2026-11-30T10:00:01.482Z",
  "organization_id": "0b6c7c1c-5b7d-4f43-9d52-5a1d3d0a7c11",
  "data": {
    "message_id": "33333333-3333-4333-8333-333333333334",
    "conversation_id": "22222222-2222-4222-8222-222222222222",
    "domain_id": "44444444-4444-4444-8444-444444444444",
    "mailbox_id": "11111111-1111-4111-8111-111111111111",
    "from": "ada@example.org",
    "to": ["support@example.com"],
    "subject": "Order 7",
    "preview": "Where is my order?"
  }
}
```

Headers: `webhook-id` (the event's id), `webhook-timestamp` (Unix seconds) and `webhook-signature`
(`v1,<base64>`, several of them while a rotated secret is still valid).

## `GET /v1/messages/{id}`

```json
{
  "message": {
    "id": "33333333-3333-4333-8333-333333333334",
    "conversation_id": "22222222-2222-4222-8222-222222222222",
    "mailbox_id": "11111111-1111-4111-8111-111111111111",
    "direction": "inbound",
    "folder": "inbox",
    "from": "ada@example.org",
    "from_name": "Ada",
    "to": ["support@example.com"],
    "cc": [],
    "reply_to": [],
    "subject": "Order 7",
    "preview": "Where is my order?",
    "received_at": "2026-11-30T10:00:00Z",
    "is_read": false,
    "is_handled": false,
    "has_attachments": false,
    "attachment_count": 0
  },
  "text": "Where is my order?",
  "html": null,
  "attachments": []
}
```
