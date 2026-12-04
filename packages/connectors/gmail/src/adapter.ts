/**
 * Gmail through Google's regular Gmail API (`gmail.googleapis.com`).
 *
 * Why not Google's Gmail MCP server: it is a Workspace Developer Preview. Every
 * Cloud project has to be enrolled before a single call works, enrolment needs
 * a Workspace address, and the preview terms bar it from public applications.
 * A self-hosted Roster cannot ask each operator for that. The regular API works
 * in any Cloud project with the Gmail API switched on.
 *
 * What this adapter does is deliberately small: the six tools of the connector
 * (search, read a thread, read a message, list labels, list drafts, create a
 * draft), each as one or a few REST calls, with answers reduced to the fields a
 * person would read. It cannot send, delete, trash or relabel anything: there
 * is no code here that calls an endpoint which does.
 *
 * Three rules hold throughout:
 *
 *  1. NOTHING FROM THE MODEL REACHES A URL PATH UNCHECKED. Ids must look like
 *     Gmail ids before they are put in a path, so `../` or `?` cannot point a
 *     call somewhere else.
 *  2. NOTHING FROM THE MODEL REACHES A MAIL HEADER UNCHECKED. Addresses must be
 *     plain addresses, and line breaks never survive into a header, so a draft
 *     cannot be given an extra recipient by a crafted subject.
 *  3. ANSWERS ARE BOUNDED. A message body is cut at `MAX_BODY_CHARS`, and a
 *     page at `MAX_PAGE_SIZE` items.
 */

import { randomBytes } from 'node:crypto';
import type { ForwardRequest, ForwardResult, UpstreamCaller } from '@roster/connector-sdk';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TIMEOUT_MS = 20_000;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
/** Detail calls made at once when a list needs one call per item. */
const CONCURRENCY = 8;
/** Longest message body returned, in characters. */
export const MAX_BODY_CHARS = 50_000;

/** Gmail's message, thread and draft ids: letters, digits, `-` and `_`. */
const ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;
/** A MIME part's position in a message, such as `1` or `1.2`. */
const PART_ID_SHAPE = /^\d{1,3}(\.\d{1,3}){0,9}$/;
/** Largest attachment read, in bytes. Text past this is not worth a model's context. */
export const MAX_ATTACHMENT_BYTES = 2_000_000;
/** Attachment types returned as text. Anything else is binary, and is not returned. */
const TEXT_TYPES =
  /^(text\/[\w.+-]+|application\/(json|xml|csv|x-yaml|yaml|javascript|x-ndjson)|[\w.+-]+\/[\w.+-]+\+(json|xml))$/i;
/** A plain address, `ada@example.com`. No name, no brackets, no spaces. */
const ADDRESS_SHAPE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Args = Record<string, unknown>;

/** A refusal or failure to hand back to the model as a tool error. */
class ToolProblem extends Error {}

/**
 * What to say when an id is not in the mailbox of the account it was used with.
 *
 * The usual cause is an id carried over from another account: Gmail ids belong
 * to one mailbox. The adapter is not told the account's name, so the wording
 * points the assistant back to its own earlier call instead.
 */
function notInMailbox(kind: 'message' | 'thread' | 'draft', id: string): string {
  return (
    `There is no ${kind} "${id}" in this account's mailbox. A Gmail ${kind} id only ` +
    'works with the account that found it: use the same account as the search that ' +
    'returned it.'
  );
}

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  partId?: string;
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  payload?: GmailPart;
}

/** What a message is reduced to. Absent fields were not asked for. */
interface MessageView {
  id: string;
  threadId?: string;
  labels?: string[];
  from?: string;
  to?: string;
  cc?: string;
  date?: string;
  subject?: string;
  snippet?: string;
  body?: string;
  bodyTruncated?: true;
  attachments?: Array<{ filename: string; mimeType: string; size: number; partId?: string }>;
}

type Detail = 'METADATA_ONLY' | 'MINIMAL' | 'FULL_CONTENT';

export function createGmailAdapter(
  fetchImpl: Fetch = (url, init) => fetch(url, init),
): UpstreamCaller {
  /**
   * One Gmail API request. `notFound` is what to say when Gmail answers 404,
   * for a request that names an id: Google's own wording ("Requested entity was
   * not found") does not tell the assistant what went wrong or what to do.
   */
  async function api<T>(
    token: string,
    path: string,
    init: RequestInit = {},
    notFound?: string,
  ): Promise<T> {
    const res = await fetchImpl(`${API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      // A delete answers 204 with no body.
      const text = await res.text();
      return (text ? JSON.parse(text) : undefined) as T;
    }
    if (res.status === 404 && notFound) throw new ToolProblem(notFound);
    // Google's error bodies carry a message and a status, never the token.
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: unknown } };
    const message = typeof body.error?.message === 'string' ? body.error.message : '';
    throw new ToolProblem(
      res.status === 401
        ? 'Gmail refused this account’s access. Reconnect the account.'
        : `Gmail answered ${res.status}${message ? `: ${oneLine(message).slice(0, 300)}` : ''}`,
    );
  }

  const getMessage = (token: string, id: string, detail: Detail) =>
    api<GmailMessage>(
      token,
      `/messages/${id}?${formatQuery(detail)}`,
      {},
      notInMailbox('message', id),
    );

  async function searchThreads(token: string, args: Args) {
    const view = oneOf(args.view, ['THREAD_VIEW_MINIMAL', 'THREAD_VIEW_METADATA_ONLY'], 'view');
    const query = new URLSearchParams({ maxResults: String(pageSize(args.pageSize)) });
    const q = optionalString(args.query, 'query');
    if (q) query.set('q', q);
    const pageToken = optionalString(args.pageToken, 'pageToken');
    if (pageToken) query.set('pageToken', pageToken);
    if (optionalBoolean(args.includeTrash, 'includeTrash')) query.set('includeSpamTrash', 'true');

    const list = await api<{ threads?: Array<{ id: string }>; nextPageToken?: string }>(
      token,
      `/threads?${query}`,
    );
    const detail: Detail = view === 'THREAD_VIEW_METADATA_ONLY' ? 'METADATA_ONLY' : 'MINIMAL';
    const threads = await mapLimited(list.threads ?? [], async ({ id }) => {
      const thread = await api<{ id: string; messages?: GmailMessage[] }>(
        token,
        `/threads/${checkedId(id, 'thread id')}?${formatQuery(detail)}`,
      );
      const messages = thread.messages ?? [];
      const first = messages[0] ? viewOf(messages[0], detail) : undefined;
      const last = messages.at(-1) ? viewOf(messages.at(-1) as GmailMessage, detail) : undefined;
      return {
        id: thread.id,
        ...(first?.subject !== undefined ? { subject: first.subject } : {}),
        from: first?.from,
        lastDate: last?.date,
        ...(last?.snippet !== undefined ? { snippet: last.snippet } : {}),
        messages: messages.length,
      };
    });
    return { threads, ...(list.nextPageToken ? { nextPageToken: list.nextPageToken } : {}) };
  }

  async function getThread(token: string, args: Args) {
    const id = checkedId(args.threadId, 'threadId');
    const detail = messageDetail(args.messageFormat);
    const thread = await api<{ id: string; messages?: GmailMessage[] }>(
      token,
      `/threads/${id}?${formatQuery(detail)}`,
      {},
      notInMailbox('thread', id),
    );
    return { id: thread.id, messages: (thread.messages ?? []).map((m) => viewOf(m, detail)) };
  }

  async function getOneMessage(token: string, args: Args) {
    const detail = messageDetail(args.messageFormat);
    return viewOf(await getMessage(token, checkedId(args.messageId, 'messageId'), detail), detail);
  }

  async function listLabels(token: string) {
    const res = await api<{ labels?: Array<{ id: string; name: string; type?: string }> }>(
      token,
      '/labels',
    );
    return {
      labels: (res.labels ?? []).map((l) => ({ id: l.id, name: l.name, type: l.type })),
    };
  }

  async function listDrafts(token: string, args: Args) {
    const view = oneOf(args.view, ['DRAFT_VIEW_METADATA_ONLY', 'DRAFT_VIEW_FULL'], 'view');
    const query = new URLSearchParams({ maxResults: String(pageSize(args.pageSize)) });
    const q = optionalString(args.query, 'query');
    if (q) query.set('q', q);
    const pageToken = optionalString(args.pageToken, 'pageToken');
    if (pageToken) query.set('pageToken', pageToken);

    const list = await api<{ drafts?: Array<{ id: string }>; nextPageToken?: string }>(
      token,
      `/drafts?${query}`,
    );
    const detail: Detail = view === 'DRAFT_VIEW_FULL' ? 'FULL_CONTENT' : 'METADATA_ONLY';
    const drafts = await mapLimited(list.drafts ?? [], async ({ id }) => {
      const draft = await api<{ id: string; message?: GmailMessage }>(
        token,
        `/drafts/${checkedId(id, 'draft id')}?${formatQuery(detail)}`,
      );
      // The draft's own id comes last: the message inside it has an id too, and
      // gmail_create_draft and the Gmail UI work with the draft's.
      if (!draft.message) return { id: draft.id };
      const { id: messageId, ...rest } = viewOf(draft.message, detail);
      return { ...rest, id: draft.id, messageId };
    });
    return { drafts, ...(list.nextPageToken ? { nextPageToken: list.nextPageToken } : {}) };
  }

  async function createDraft(token: string, args: Args) {
    // Checked before anything is asked of Gmail.
    const fields = draftFields(args);
    let subject = fields.subject;

    const headers: Array<[string, string]> = [];
    let threadId: string | undefined;
    const replyTo = args.replyToMessageId;
    if (replyTo !== undefined) {
      // Threading needs the original's Message-ID, and a reply keeps its subject.
      const replyToId = checkedId(replyTo, 'replyToMessageId');
      const original = await api<GmailMessage>(
        token,
        `/messages/${replyToId}?format=metadata` +
          '&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=Subject',
        {},
        `Nothing was drafted. ${notInMailbox('message', replyToId)}`,
      );
      threadId = original.threadId;
      const messageId = header(original.payload, 'Message-ID');
      if (messageId) {
        const references = header(original.payload, 'References');
        headers.push(['In-Reply-To', messageId]);
        headers.push(['References', references ? `${references} ${messageId}` : messageId]);
      }
      if (subject === undefined) {
        const was = header(original.payload, 'Subject') ?? '';
        subject = /^re:/i.test(was) ? was : `Re: ${was}`;
      }
    }

    const raw = buildMime({ ...fields, subject: subject ?? '', headers });
    const draft = await api<{ id: string; message?: { id?: string; threadId?: string } }>(
      token,
      '/drafts',
      {
        method: 'POST',
        body: JSON.stringify({ message: { raw, ...(threadId ? { threadId } : {}) } }),
      },
    );
    return {
      draftId: draft.id,
      messageId: draft.message?.id,
      threadId: draft.message?.threadId,
      note: 'Saved to Drafts. Nothing was sent.',
    };
  }

  /**
   * Replace a draft's content. The draft stays in its thread, and a reply
   * stays a reply: its threading headers are read back and kept, since a model
   * rewriting the text has no way to pass them.
   */
  async function updateDraft(token: string, args: Args) {
    const id = checkedId(args.draftId, 'draftId');
    const fields = draftFields(args);
    const was = await api<{ id: string; message?: GmailMessage }>(
      token,
      `/drafts/${id}?format=metadata&metadataHeaders=In-Reply-To&metadataHeaders=References` +
        '&metadataHeaders=Subject',
      {},
      `Nothing was changed. ${notInMailbox('draft', id)}`,
    );
    const headers: Array<[string, string]> = [];
    for (const name of ['In-Reply-To', 'References']) {
      const value = header(was.message?.payload, name);
      if (value) headers.push([name, value]);
    }
    const threadId = was.message?.threadId;
    // No subject given keeps the one the draft has.
    const subject = fields.subject ?? header(was.message?.payload, 'Subject') ?? '';
    const raw = buildMime({ ...fields, subject, headers });
    const draft = await api<{ id: string; message?: { id?: string; threadId?: string } }>(
      token,
      `/drafts/${id}`,
      {
        method: 'PUT',
        body: JSON.stringify({ id, message: { raw, ...(threadId ? { threadId } : {}) } }),
      },
      `Nothing was changed. ${notInMailbox('draft', id)}`,
    );
    return {
      draftId: draft.id,
      messageId: draft.message?.id,
      threadId: draft.message?.threadId,
      note: 'The draft was replaced. Nothing was sent.',
    };
  }

  /** Delete a draft. Gmail deletes it outright; it does not go to Trash. */
  async function deleteDraft(token: string, args: Args) {
    const id = checkedId(args.draftId, 'draftId');
    await api(token, `/drafts/${id}`, { method: 'DELETE' }, notInMailbox('draft', id));
    return { draftId: id, note: 'The draft was deleted. Mail that was sent is not affected.' };
  }

  /**
   * Read a text attachment. The part is found by its position in the message,
   * because Gmail gives an attachment a new id each time the message is read.
   */
  async function getAttachment(token: string, args: Args) {
    const messageId = checkedId(args.messageId, 'messageId');
    const partId = optionalString(args.partId, 'partId');
    if (!partId || !PART_ID_SHAPE.test(partId)) {
      throw new ToolProblem(
        'partId is required: the partId of an attachment from gmail_get_message.',
      );
    }
    const message = await getMessage(token, messageId, 'FULL_CONTENT');
    const part = message.payload ? findPart(message.payload, partId) : undefined;
    if (!part?.filename) {
      throw new ToolProblem(`Message "${messageId}" has no attachment at partId "${partId}".`);
    }
    const mimeType = part.mimeType ?? 'application/octet-stream';
    const size = part.body?.size ?? 0;
    const about = { filename: part.filename, mimeType, size };
    if (!TEXT_TYPES.test(mimeType)) {
      throw new ToolProblem(
        `"${oneLine(part.filename).slice(0, 120)}" is ${oneLine(mimeType).slice(0, 80)}, not text. ` +
          'Roster returns text attachments only; open this one in Gmail.',
      );
    }
    if (size > MAX_ATTACHMENT_BYTES) {
      throw new ToolProblem(
        `"${oneLine(part.filename).slice(0, 120)}" is ${size} bytes, over Roster's ` +
          `${MAX_ATTACHMENT_BYTES}-byte limit for attachments; open it in Gmail.`,
      );
    }
    let data = part.body?.data;
    if (data === undefined && part.body?.attachmentId) {
      const res = await api<{ data?: string }>(
        token,
        `/messages/${messageId}/attachments/${encodeURIComponent(part.body.attachmentId)}`,
        {},
        notInMailbox('message', messageId),
      );
      data = res.data;
    }
    const text = decode(data ?? '');
    return text.length > MAX_BODY_CHARS
      ? { ...about, text: text.slice(0, MAX_BODY_CHARS), textTruncated: true }
      : { ...about, text };
  }

  const tools: Record<string, (token: string, args: Args) => Promise<unknown>> = {
    search_threads: searchThreads,
    get_thread: getThread,
    get_message: getOneMessage,
    list_labels: listLabels,
    list_drafts: listDrafts,
    create_draft: createDraft,
    update_draft: updateDraft,
    delete_draft: deleteDraft,
    get_attachment: getAttachment,
  };

  return {
    async call(req: ForwardRequest): Promise<ForwardResult> {
      const tool = Object.hasOwn(tools, req.tool) ? tools[req.tool] : undefined;
      if (!tool) return problem(`Gmail has no tool "${oneLine(req.tool).slice(0, 80)}" here.`);
      try {
        const result = await tool(req.accessToken, req.args);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (err) {
        if (err instanceof ToolProblem) return problem(err.message);
        throw err;
      }
    },
  };
}

/** The adapter the Gmail connector uses, on the global `fetch`. */
export const gmailAdapter = createGmailAdapter();

/** A draft's fields, checked. Create and update take the same ones. */
function draftFields(args: Args) {
  return {
    to: addresses(args.to, 'to'),
    cc: addresses(args.cc, 'cc'),
    bcc: addresses(args.bcc, 'bcc'),
    subject: optionalString(args.subject, 'subject'),
    body: optionalString(args.body, 'body') ?? '',
    htmlBody: optionalString(args.htmlBody, 'htmlBody'),
  };
}

function problem(text: string): ForwardResult {
  return { content: [{ type: 'text', text }], isError: true };
}

// --- arguments -------------------------------------------------------------

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ToolProblem(`${name} must be a string.`);
  return value;
}

function optionalBoolean(value: unknown, name: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new ToolProblem(`${name} must be true or false.`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (value === undefined || value === null) return allowed[0] as T;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value))
    return value as T;
  throw new ToolProblem(`${name} must be one of: ${allowed.join(', ')}.`);
}

function pageSize(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_PAGE_SIZE;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolProblem('pageSize must be a number.');
  }
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(value)));
}

function checkedId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !ID_SHAPE.test(value)) {
    throw new ToolProblem(`${name} is not a Gmail id.`);
  }
  return value;
}

function messageDetail(value: unknown): Detail {
  return oneOf(value, ['FULL_CONTENT', 'MINIMAL', 'METADATA_ONLY'], 'messageFormat');
}

function addresses(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ToolProblem(`${name} must be a list of addresses.`);
  return value.map((item) => {
    if (typeof item !== 'string' || !ADDRESS_SHAPE.test(item.trim())) {
      throw new ToolProblem(
        `${name} contains something that is not a plain address. Use ada@example.com, ` +
          'without a name or angle brackets.',
      );
    }
    return item.trim();
  });
}

// --- reading ---------------------------------------------------------------

/** The query that asks Gmail for exactly the fields a detail level shows. */
function formatQuery(detail: Detail): string {
  if (detail === 'FULL_CONTENT') return 'format=full';
  const names = ['From', 'To', 'Cc', 'Date', ...(detail === 'MINIMAL' ? ['Subject'] : [])];
  return ['format=metadata', ...names.map((n) => `metadataHeaders=${n}`)].join('&');
}

function header(part: GmailPart | undefined, name: string): string | undefined {
  const found = part?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return found?.value;
}

function viewOf(message: GmailMessage, detail: Detail): MessageView {
  const p = message.payload;
  const view: MessageView = {
    id: message.id,
    threadId: message.threadId,
    labels: message.labelIds,
    from: header(p, 'From'),
    to: header(p, 'To'),
    cc: header(p, 'Cc'),
    date: header(p, 'Date'),
  };
  if (detail !== 'METADATA_ONLY') {
    view.subject = header(p, 'Subject') ?? '';
    view.snippet = decodeEntities(message.snippet ?? '');
  }
  if (detail === 'FULL_CONTENT' && p) {
    const text = bodyText(p);
    if (text.length > MAX_BODY_CHARS) {
      view.body = text.slice(0, MAX_BODY_CHARS);
      view.bodyTruncated = true;
    } else {
      view.body = text;
    }
    const attachments = attachmentsOf(p);
    if (attachments.length) view.attachments = attachments;
  }
  return view;
}

/** The readable text of a message: its plain-text part, else its HTML as text. */
function bodyText(root: GmailPart): string {
  let plain: string | undefined;
  let html: string | undefined;
  walk(root, (part) => {
    if (part.filename || !part.body?.data) return;
    if (part.mimeType === 'text/plain' && plain === undefined) plain = decode(part.body.data);
    if (part.mimeType === 'text/html' && html === undefined) html = decode(part.body.data);
  });
  if (plain !== undefined) return plain.trim();
  return html !== undefined ? htmlToText(html) : '';
}

function attachmentsOf(root: GmailPart): NonNullable<MessageView['attachments']> {
  const found: NonNullable<MessageView['attachments']> = [];
  walk(root, (part) => {
    if (part.filename) {
      found.push({
        filename: part.filename,
        mimeType: part.mimeType ?? 'application/octet-stream',
        size: part.body?.size ?? 0,
        // What gmail_get_attachment takes to read it.
        ...(part.partId ? { partId: part.partId } : {}),
      });
    }
  });
  return found;
}

/** The part at a position such as `1.2`, if the message has one. */
function findPart(root: GmailPart, partId: string): GmailPart | undefined {
  let found: GmailPart | undefined;
  walk(root, (part) => {
    if (found === undefined && part.partId === partId) found = part;
  });
  return found;
}

function walk(part: GmailPart, visit: (part: GmailPart) => void, depth = 0): void {
  // MIME nests, and a message can be built to nest deeply. Twenty levels is far
  // past anything a mail client produces.
  if (depth > 20) return;
  visit(part);
  for (const child of part.parts ?? []) walk(child, visit, depth + 1);
}

function decode(data: string): string {
  return Buffer.from(data, 'base64url').toString('utf8');
}

function htmlToText(html: string): string {
  const text = html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, '&');
}

// --- writing ---------------------------------------------------------------

/**
 * A draft as a MIME message, base64url-encoded the way the API takes it.
 *
 * Every header value passes through `oneLine` (no CR or LF survives) and every
 * address has already matched `ADDRESS_SHAPE`, so nothing the model wrote can
 * start a header of its own.
 */
export function buildMime(draft: {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  headers?: Array<[string, string]>;
}): string {
  const lines: string[] = [];
  if (draft.to.length) lines.push(`To: ${draft.to.join(', ')}`);
  if (draft.cc.length) lines.push(`Cc: ${draft.cc.join(', ')}`);
  if (draft.bcc.length) lines.push(`Bcc: ${draft.bcc.join(', ')}`);
  lines.push(`Subject: ${encodeHeader(oneLine(draft.subject))}`);
  for (const [name, value] of draft.headers ?? []) lines.push(`${name}: ${oneLine(value)}`);
  lines.push('MIME-Version: 1.0');

  if (draft.htmlBody === undefined) {
    lines.push(...textPart('text/plain', draft.body));
  } else {
    const boundary = `roster-${randomBytes(12).toString('hex')}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, '');
    lines.push(`--${boundary}`, ...textPart('text/plain', draft.body));
    lines.push(`--${boundary}`, ...textPart('text/html', draft.htmlBody));
    lines.push(`--${boundary}--`);
  }
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

function textPart(type: string, content: string): string[] {
  const encoded = Buffer.from(content, 'utf8').toString('base64');
  return [
    `Content-Type: ${type}; charset="UTF-8"`,
    'Content-Transfer-Encoding: base64',
    '',
    ...(encoded.match(/.{1,76}/g) ?? ['']),
  ];
}

/** RFC 2047: a header with anything outside printable ASCII, as encoded words. */
function encodeHeader(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk = '';
  for (const char of value) {
    // An encoded word may be 75 characters; 45 bytes of text keeps it under.
    if (Buffer.byteLength(chunk + char, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(' ');
}

/** One line: line breaks and other control characters become spaces. */
function oneLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1f\x7f]+/g, ' ');
}

// --- helpers ---------------------------------------------------------------

async function mapLimited<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}
