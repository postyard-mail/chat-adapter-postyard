import { type AdapterPostableMessage, BaseFormatConverter, convertEmojiPlaceholders, paragraph, parseMarkdown, type Root, root, stringifyMarkdown, text } from "chat";

/** The parts of mdast that the HTML of an email needs. */
interface Node {
  type: string;
  children?: Node[];
  value?: string;
  url?: string;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
}

export class PostyardFormatConverter extends BaseFormatConverter {
  /** Email text is not Markdown: what a sender typed stays as it is. */
  toAst(value: string): Root {
    return root([paragraph([text(value)])]);
  }

  fromAst(ast: Root): string {
    return stringifyMarkdown(ast).trimEnd();
  }

  /** The bodies of an email. Strings, raw text and cards are plain text; Markdown also becomes HTML. */
  renderEmail(message: AdapterPostableMessage): { text: string; html?: string } {
    const plain = emoji(this.renderPostable(message as Parameters<this["renderPostable"]>[0]));
    if (typeof message === "string") return { text: plain };
    if ("markdown" in message) {
      const markdown = emoji(message.markdown);
      return { text: markdown.trim(), html: toHtml(parseMarkdown(markdown) as Node) };
    }
    if ("ast" in message) return { text: plain, html: emoji(toHtml(message.ast as Node)) };
    return { text: plain };
  }
}

function emoji(value: string): string {
  // Any platform whose emoji are plain Unicode.
  return convertEmojiPlaceholders(value, "messenger");
}

const WRAPPED: Record<string, [string, string]> = {
  paragraph: ["<p>", "</p>"],
  strong: ["<strong>", "</strong>"],
  emphasis: ["<em>", "</em>"],
  blockquote: ["<blockquote>", "</blockquote>"],
  listItem: ["<li>", "</li>"],
  tableRow: ["<p>", "</p>"],
};

/** Only the formatting that Postyard keeps. Raw HTML in the Markdown is shown as text. */
export function toHtml(node: Node): string {
  const inner = () => (node.children ?? []).map(toHtml).join("");
  const wrapped = WRAPPED[node.type];
  if (wrapped) return wrapped[0] + inner() + wrapped[1];
  switch (node.type) {
    case "break":
      return "<br>";
    case "thematicBreak":
      return "";
    case "heading": {
      const level = Math.min(Math.max(node.depth ?? 1, 1), 6);
      return `<h${level}>${inner()}</h${level}>`;
    }
    case "list":
      if (!node.ordered) return `<ul>${inner()}</ul>`;
      return `<ol${node.start && node.start !== 1 ? ` start="${node.start}"` : ""}>${inner()}</ol>`;
    case "link":
      return /^(https?:|mailto:)/i.test(node.url ?? "") ? `<a href="${escape(node.url!)}">${inner()}</a>` : inner();
    case "image":
      return "";
    case "code":
      return `<p>${escape(node.value ?? "").replace(/\n/g, "<br>")}</p>`;
    case "tableCell":
      return `${inner()} `;
    default:
      return node.children ? inner() : escape(node.value ?? "");
  }
}

function escape(value: string): string {
  return value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

const SKIPPED = ["style", "script", "head", "title"];
const BLOCK = /^\/?(p|div|br|li|tr|h[1-6]|blockquote|table|ul|ol|hr)\b/i;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** The text of an HTML-only email, in one pass: senders choose its length. */
export function htmlToText(html: string): string {
  // Only ASCII: lowering other letters can change the length, and with it every position.
  const lower = html.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const past = (end: string, from: number) => {
    const at = lower.indexOf(end, from);
    return at === -1 ? html.length : at + end.length;
  };
  let out = "";
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf("<", i);
    if (open === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, open);
    if (html.startsWith("<!--", open)) {
      i = past("-->", open);
      continue;
    }
    const tag = html.slice(open + 1, open + 16);
    if (BLOCK.test(tag)) out += "\n";
    const skipped = SKIPPED.find((name) => new RegExp(`^${name}\\b`, "i").test(tag));
    i = past(">", skipped ? past(`</${skipped}`, open) : open);
  }
  return out
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (all, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? all;
      const code = dec ? Number(dec) : Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .split("\n")
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
