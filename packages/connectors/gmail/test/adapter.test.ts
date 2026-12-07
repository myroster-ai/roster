/**
 * The Gmail adapter against a fake Gmail API.
 *
 * Each test records the requests the adapter makes, so it can assert what was
 * asked of Google as well as what came back. The fake answers the way the
 * Gmail API v1 documents its responses.
 */

import { describe, expect, it } from 'vitest';
import { upstreamToolName } from '@roster/connector-sdk';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_BODY_CHARS,
  createGmailAdapter,
  gmailConnector,
} from '../src/index';

const TOKEN = 'ya29.a0-test-access-token';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

type Handler = (url: URL, init: RequestInit) => unknown;

interface Seen {
  url: URL;
  method: string;
  auth: string | null;
  body?: unknown;
}

/** An adapter on a fake API. `routes` maps a path (without the query) to an answer. */
function gmail(routes: Record<string, Handler | { status: number; body: unknown }>) {
  const seen: Seen[] = [];
  const adapter = createGmailAdapter(async (raw, init = {}) => {
    const url = new URL(raw);
    const headers = new Headers(init.headers);
    seen.push({
      url,
      method: init.method ?? 'GET',
      auth: headers.get('Authorization'),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const route = routes[url.pathname.replace('/gmail/v1/users/me', '')];
    if (!route)
      return new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 });
    if (typeof route === 'function') {
      const answer = route(url, init);
      // null stands for Gmail's empty 204, as a delete answers.
      return answer === null ? new Response(null, { status: 204 }) : Response.json(answer);
    }
    return new Response(JSON.stringify(route.body), { status: route.status });
  });
  const call = (tool: string, args: Record<string, unknown> = {}) =>
    adapter.call({
      connectorId: 'gmail',
      tool,
      args,
      upstream: gmailConnector.upstream,
      accessToken: TOKEN,
    });
  return { call, seen };
}

/** The JSON a successful call returned. */
function json(result: { content: unknown; isError: boolean }): any {
  expect(result.isError).toBe(false);
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
}

function text(result: { content: unknown }): string {
  return (result.content as Array<{ text: string }>)[0]!.text;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

function message(id: string, headers: Record<string, string>, payload: object = {}) {
  return {
    id,
    threadId: 't1',
    labelIds: ['INBOX'],
    snippet: 'Hello &amp; welcome',
    payload: {
      headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
      ...payload,
    },
  };
}

describe('searching threads', () => {
  const routes = {
    '/threads': () => ({ threads: [{ id: 't1' }, { id: 't2' }], nextPageToken: 'next' }),
    '/threads/t1': () => ({
      id: 't1',
      messages: [
        message('m1', { From: 'amy@example.com', Subject: 'Lunch', Date: 'Mon' }),
        message('m2', { Date: 'Tue' }),
      ],
    }),
    '/threads/t2': () => ({
      id: 't2',
      messages: [message('m3', { From: 'bo@example.com', Subject: 'Hi' })],
    }),
  };

  it('asks Gmail with the query, a page size and the page token', async () => {
    const { call, seen } = gmail(routes);
    await call('search_threads', { query: 'from:amy', pageSize: 5, pageToken: 'p2' });
    const list = seen[0]!.url;
    expect(list.pathname).toBe('/gmail/v1/users/me/threads');
    expect(list.searchParams.get('q')).toBe('from:amy');
    expect(list.searchParams.get('maxResults')).toBe('5');
    expect(list.searchParams.get('pageToken')).toBe('p2');
    expect(list.searchParams.has('includeSpamTrash')).toBe(false);
  });

  it('keeps the page size between 1 and 50', async () => {
    const { call, seen } = gmail(routes);
    await call('search_threads', { pageSize: 5000 });
    await call('search_threads', { pageSize: -3 });
    expect(
      seen
        .filter((s) => s.url.pathname.endsWith('/threads'))
        .map((s) => s.url.searchParams.get('maxResults')),
    ).toEqual(['50', '1']);
  });

  it('returns each thread with its subject, sender, latest date and snippet', async () => {
    const { call } = gmail(routes);
    const result = json(await call('search_threads', {}));
    expect(result.nextPageToken).toBe('next');
    expect(result.threads[0]).toEqual({
      id: 't1',
      subject: 'Lunch',
      from: 'amy@example.com',
      lastDate: 'Tue',
      snippet: 'Hello & welcome',
      messages: 2,
    });
  });

  it('leaves out subject and snippet in the metadata-only view, and does not ask for them', async () => {
    const { call, seen } = gmail(routes);
    const result = json(await call('search_threads', { view: 'THREAD_VIEW_METADATA_ONLY' }));
    expect(result.threads[0]).not.toHaveProperty('subject');
    expect(result.threads[0]).not.toHaveProperty('snippet');
    const detail = seen.find((s) => s.url.pathname.endsWith('/threads/t1'))!.url;
    expect(detail.searchParams.getAll('metadataHeaders')).not.toContain('Subject');
  });

  it('includes Spam and Trash only when asked', async () => {
    const { call, seen } = gmail(routes);
    await call('search_threads', { includeTrash: true });
    expect(seen[0]!.url.searchParams.get('includeSpamTrash')).toBe('true');
  });
});

describe('reading', () => {
  it('returns the plain-text body of a message, decoded', async () => {
    const { call } = gmail({
      '/messages/m1': () =>
        message(
          'm1',
          { From: 'amy@example.com', Subject: 'Lunch' },
          {
            mimeType: 'multipart/alternative',
            parts: [
              { mimeType: 'text/plain', body: { data: b64('Plain words, ünïcode.') } },
              { mimeType: 'text/html', body: { data: b64('<p>HTML words</p>') } },
            ],
          },
        ),
    });
    const result = json(await call('get_message', { messageId: 'm1' }));
    expect(result).toMatchObject({
      id: 'm1',
      from: 'amy@example.com',
      subject: 'Lunch',
      body: 'Plain words, ünïcode.',
    });
  });

  it('turns an HTML-only body into text, without its scripts or styles', async () => {
    const html =
      '<style>p{color:red}</style><p>First &amp; second</p><script>alert(1)</script><div>Third<br>line</div>';
    const { call } = gmail({
      '/messages/m1': () => message('m1', {}, { mimeType: 'text/html', body: { data: b64(html) } }),
    });
    expect(json(await call('get_message', { messageId: 'm1' })).body).toBe(
      'First & second\nThird\nline',
    );
  });

  it('cuts a very long body and says so', async () => {
    const { call } = gmail({
      '/messages/m1': () =>
        message(
          'm1',
          {},
          { mimeType: 'text/plain', body: { data: b64('x'.repeat(MAX_BODY_CHARS + 10)) } },
        ),
    });
    const result = json(await call('get_message', { messageId: 'm1' }));
    expect(result.body).toHaveLength(MAX_BODY_CHARS);
    expect(result.bodyTruncated).toBe(true);
  });

  it('lists attachments by name and size, without their content', async () => {
    const { call } = gmail({
      '/messages/m1': () =>
        message(
          'm1',
          {},
          {
            mimeType: 'multipart/mixed',
            parts: [
              { mimeType: 'text/plain', body: { data: b64('See attached.') } },
              {
                mimeType: 'application/pdf',
                filename: 'invoice.pdf',
                body: { attachmentId: 'a1', size: 1234 },
              },
            ],
          },
        ),
    });
    expect(json(await call('get_message', { messageId: 'm1' })).attachments).toEqual([
      { filename: 'invoice.pdf', mimeType: 'application/pdf', size: 1234 },
    ]);
  });

  it('asks only for headers when no body is wanted, and returns none', async () => {
    const { call, seen } = gmail({
      '/threads/t1': () => ({ id: 't1', messages: [message('m1', { From: 'a@b.co' })] }),
    });
    const result = json(
      await call('get_thread', { threadId: 't1', messageFormat: 'METADATA_ONLY' }),
    );
    expect(seen[0]!.url.searchParams.get('format')).toBe('metadata');
    expect(result.messages[0]).not.toHaveProperty('body');
    expect(result.messages[0]).not.toHaveProperty('subject');
  });

  it('refuses an id that is not a Gmail id, before calling Gmail', async () => {
    const { call, seen } = gmail({});
    for (const id of ['../drafts', 'm1?format=raw', 'a/b', '', 'x'.repeat(200)]) {
      const result = await call('get_message', { messageId: id });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('not a Gmail id');
    }
    expect(seen).toHaveLength(0);
  });

  it('lists labels with their ids', async () => {
    const { call } = gmail({
      '/labels': () => ({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user', color: {} }] }),
    });
    expect(json(await call('list_labels'))).toEqual({
      labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }],
    });
  });

  it('lists drafts, with their bodies only when asked', async () => {
    const routes = {
      '/drafts': () => ({ drafts: [{ id: 'r-1' }] }),
      '/drafts/r-1': () => ({
        id: 'r-1',
        message: message(
          'm9',
          { To: 'bo@example.com', Subject: 'Draft' },
          { mimeType: 'text/plain', body: { data: b64('Body') } },
        ),
      }),
    };
    const brief = json(await gmail(routes).call('list_drafts'));
    expect(brief.drafts[0]).toMatchObject({ id: 'r-1', to: 'bo@example.com' });
    expect(brief.drafts[0]).not.toHaveProperty('body');
    const full = json(await gmail(routes).call('list_drafts', { view: 'DRAFT_VIEW_FULL' }));
    expect(full.drafts[0]).toMatchObject({ subject: 'Draft', body: 'Body' });
  });
});

describe('creating a draft', () => {
  const created = { '/drafts': () => ({ id: 'r-1', message: { id: 'm1', threadId: 't1' } }) };

  /** The MIME message the adapter sent, decoded. */
  function mimeOf(seen: Seen[]): string {
    const post = seen.find((s) => s.method === 'POST')!;
    return Buffer.from(
      (post.body as { message: { raw: string } }).message.raw,
      'base64url',
    ).toString('utf8');
  }

  it('saves a draft and says nothing was sent', async () => {
    const { call, seen } = gmail(created);
    const result = json(
      await call('create_draft', {
        to: ['bo@example.com'],
        cc: ['cy@example.com'],
        subject: 'Plan',
        body: 'Hi Bo',
      }),
    );
    expect(result).toEqual({
      draftId: 'r-1',
      messageId: 'm1',
      threadId: 't1',
      note: 'Saved to Drafts. Nothing was sent.',
    });
    const mime = mimeOf(seen);
    expect(mime).toContain('To: bo@example.com\r\n');
    expect(mime).toContain('Cc: cy@example.com\r\n');
    expect(mime).toContain('Subject: Plan\r\n');
    expect(mime).toContain(Buffer.from('Hi Bo').toString('base64'));
  });

  it('cannot be given an extra header through the subject', async () => {
    const { call, seen } = gmail(created);
    json(
      await call('create_draft', {
        to: ['bo@example.com'],
        subject: 'Hi\r\nBcc: eve@example.com',
        body: 'x',
      }),
    );
    const mime = mimeOf(seen);
    expect(mime).not.toMatch(/^Bcc:/m);
    expect(mime).toContain('Subject: Hi Bcc: eve@example.com\r\n');
  });

  it('refuses an address with a name, brackets or a line break', async () => {
    const { call, seen } = gmail(created);
    for (const bad of [
      'Bo <bo@example.com>',
      'bo@example.com\r\nBcc: eve@example.com',
      'not an address',
      'a@b',
    ]) {
      const result = await call('create_draft', { to: [bad], body: 'x' });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('not a plain address');
    }
    expect(seen).toHaveLength(0);
  });

  it('encodes a subject outside ASCII so mail clients show it', async () => {
    const { call, seen } = gmail(created);
    json(
      await call('create_draft', {
        to: ['bo@example.com'],
        subject: 'Sastanak u četvrtak',
        body: 'x',
      }),
    );
    const subject = /^Subject: (.*)$/m.exec(mimeOf(seen))![1]!;
    expect(subject).toMatch(/^=\?UTF-8\?B\?/);
    const decoded = subject
      .split(' ')
      .map((w) => Buffer.from(w.replace(/^=\?UTF-8\?B\?|\?=$/g, ''), 'base64').toString('utf8'))
      .join('');
    expect(decoded).toBe('Sastanak u četvrtak');
  });

  it('sends an HTML body as an alternative to the plain one', async () => {
    const { call, seen } = gmail(created);
    json(
      await call('create_draft', {
        to: ['bo@example.com'],
        body: 'plain',
        htmlBody: '<b>rich</b>',
      }),
    );
    const mime = mimeOf(seen);
    expect(mime).toMatch(/Content-Type: multipart\/alternative; boundary="roster-[0-9a-f]+"/);
    expect(mime).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(mime).toContain('Content-Type: text/html; charset="UTF-8"');
  });

  it('joins the thread of the message it replies to', async () => {
    const { call, seen } = gmail({
      ...created,
      '/messages/m0': () => ({
        id: 'm0',
        threadId: 't9',
        payload: {
          headers: [
            { name: 'Message-ID', value: '<orig@mail>' },
            { name: 'Subject', value: 'Lunch?' },
            { name: 'References', value: '<older@mail>' },
          ],
        },
      }),
    });
    json(
      await call('create_draft', { to: ['amy@example.com'], body: 'Yes', replyToMessageId: 'm0' }),
    );
    const post = seen.find((s) => s.method === 'POST')!;
    expect((post.body as { message: { threadId: string } }).message.threadId).toBe('t9');
    const mime = mimeOf(seen);
    expect(mime).toContain('In-Reply-To: <orig@mail>\r\n');
    expect(mime).toContain('References: <older@mail> <orig@mail>\r\n');
    expect(mime).toContain('Subject: Re: Lunch?\r\n');
  });
});

describe('changing and deleting a draft', () => {
  /** The draft the reply test left: in thread t9, replying to <orig@mail>. */
  const existing = () => ({
    id: 'r-1',
    message: {
      id: 'm1',
      threadId: 't9',
      payload: {
        headers: [
          { name: 'In-Reply-To', value: '<orig@mail>' },
          { name: 'References', value: '<older@mail> <orig@mail>' },
          { name: 'Subject', value: 'Re: Lunch?' },
        ],
      },
    },
  });

  function mimeOfPut(seen: Seen[]): string {
    const put = seen.find((s) => s.method === 'PUT')!;
    return Buffer.from(
      (put.body as { message: { raw: string } }).message.raw,
      'base64url',
    ).toString('utf8');
  }

  it('replaces the content and keeps the draft a reply, in its thread', async () => {
    const { call, seen } = gmail({
      '/drafts/r-1': (_url, init) =>
        init.method === 'PUT' ? { id: 'r-1', message: { id: 'm2', threadId: 't9' } } : existing(),
    });
    const result = json(
      await call('update_draft', { draftId: 'r-1', to: ['amy@example.com'], body: 'No' }),
    );
    expect(result).toEqual({
      draftId: 'r-1',
      messageId: 'm2',
      threadId: 't9',
      note: 'The draft was replaced. Nothing was sent.',
    });
    const put = seen.find((s) => s.method === 'PUT')!;
    expect(put.body).toMatchObject({ id: 'r-1', message: { threadId: 't9' } });
    const mime = mimeOfPut(seen);
    expect(mime).toContain('To: amy@example.com\r\n');
    expect(mime).toContain('In-Reply-To: <orig@mail>\r\n');
    expect(mime).toContain('References: <older@mail> <orig@mail>\r\n');
    // No subject given keeps the one it had.
    expect(mime).toContain('Subject: Re: Lunch?\r\n');
  });

  it('refuses a bad address before asking Gmail anything', async () => {
    const { call, seen } = gmail({ '/drafts/r-1': existing });
    const result = await call('update_draft', { draftId: 'r-1', to: ['Amy <amy@example.com>'] });
    expect(result.isError).toBe(true);
    expect(seen).toHaveLength(0);
  });

  it('says a draft from another mailbox is not there, and changes nothing', async () => {
    const { call, seen } = gmail({});
    const result = await call('update_draft', { draftId: 'r-404', body: 'x' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Nothing was changed. There is no draft "r-404"');
    expect(seen.some((s) => s.method === 'PUT')).toBe(false);
  });

  it('deletes a draft, taking Gmail’s empty answer as done', async () => {
    const { call, seen } = gmail({ '/drafts/r-1': () => null });
    expect(json(await call('delete_draft', { draftId: 'r-1' }))).toEqual({
      draftId: 'r-1',
      note: 'The draft was deleted. Mail that was sent is not affected.',
    });
    expect(seen.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([
      'DELETE /gmail/v1/users/me/drafts/r-1',
    ]);
  });
});

describe('reading an attachment', () => {
  const withParts = (parts: object[]) => () =>
    message('m1', {}, { mimeType: 'multipart/mixed', partId: '', parts });

  it('returns a text attachment, found by partId and fetched by its current id', async () => {
    const { call, seen } = gmail({
      '/messages/m1': withParts([
        { partId: '0', mimeType: 'text/plain', body: { data: b64('See attached.') } },
        {
          partId: '1',
          mimeType: 'text/csv',
          filename: 'q3.csv',
          body: { attachmentId: 'fresh-id', size: 12 },
        },
      ]),
      '/messages/m1/attachments/fresh-id': () => ({ data: b64('a,b\n1,2\n'), size: 12 }),
    });
    expect(json(await call('get_attachment', { messageId: 'm1', partId: '1' }))).toEqual({
      filename: 'q3.csv',
      mimeType: 'text/csv',
      size: 12,
      text: 'a,b\n1,2\n',
    });
    expect(seen[0]!.url.searchParams.get('format')).toBe('full');
  });

  it('lists attachments with the partId that reads them', async () => {
    const { call } = gmail({
      '/messages/m1': withParts([
        {
          partId: '1',
          mimeType: 'text/csv',
          filename: 'q3.csv',
          body: { attachmentId: 'x', size: 12 },
        },
      ]),
    });
    expect(json(await call('get_message', { messageId: 'm1' })).attachments).toEqual([
      { filename: 'q3.csv', mimeType: 'text/csv', size: 12, partId: '1' },
    ]);
  });

  it('does not return a binary file, and says to open it in Gmail', async () => {
    const { call, seen } = gmail({
      '/messages/m1': withParts([
        {
          partId: '1',
          mimeType: 'application/pdf',
          filename: 'invoice.pdf',
          body: { attachmentId: 'a', size: 9 },
        },
      ]),
    });
    const result = await call('get_attachment', { messageId: 'm1', partId: '1' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Roster returns text attachments only');
    expect(seen.some((s) => s.url.pathname.includes('/attachments/'))).toBe(false);
  });

  it('does not download an attachment over the size limit', async () => {
    const { call, seen } = gmail({
      '/messages/m1': withParts([
        {
          partId: '1',
          mimeType: 'text/plain',
          filename: 'big.log',
          body: { attachmentId: 'a', size: MAX_ATTACHMENT_BYTES + 1 },
        },
      ]),
    });
    expect((await call('get_attachment', { messageId: 'm1', partId: '1' })).isError).toBe(true);
    expect(seen.some((s) => s.url.pathname.includes('/attachments/'))).toBe(false);
  });

  it('says which part is missing, and refuses a partId that is not one', async () => {
    const { call } = gmail({ '/messages/m1': withParts([]) });
    expect(text(await call('get_attachment', { messageId: 'm1', partId: '4' }))).toContain(
      'has no attachment at partId "4"',
    );
    expect(text(await call('get_attachment', { messageId: 'm1', partId: '../x' }))).toContain(
      'partId is required',
    );
  });
});

describe('what reaches Google, and what comes back', () => {
  it('sends nothing but GET for every read', async () => {
    // Gmail's reads are Roster's own code, so there is no provider label to
    // check them against (apps/gateway-server/test/connector-reads.test.ts). A
    // read runs without approval and on read-only accounts, so every request
    // it makes must be a GET. A new read must be added here.
    const argsFor: Record<string, Record<string, unknown>> = {
      search_threads: {},
      get_thread: { threadId: 't1' },
      get_message: { messageId: 'm1' },
      list_labels: {},
      list_drafts: { view: 'DRAFT_VIEW_FULL' },
      get_attachment: { messageId: 'm1', partId: '1' },
    };
    const reads = gmailConnector.tools.filter((t) => t.mutates === false).map(upstreamToolName);
    expect(reads.sort()).toEqual(Object.keys(argsFor).sort());
    const routes = {
      '/threads': () => ({ threads: [{ id: 't1' }] }),
      '/threads/t1': () => ({ id: 't1', messages: [message('m1', { Subject: 'Hi' })] }),
      '/messages/m1': () =>
        message(
          'm1',
          {},
          {
            mimeType: 'multipart/mixed',
            partId: '',
            parts: [
              {
                partId: '1',
                mimeType: 'text/csv',
                filename: 'q3.csv',
                body: { attachmentId: 'a-1', size: 4 },
              },
            ],
          },
        ),
      '/messages/m1/attachments/a-1': () => ({ data: b64('a,b\n'), size: 4 }),
      '/labels': () => ({ labels: [] }),
      '/drafts': () => ({ drafts: [{ id: 'r-1' }] }),
      '/drafts/r-1': () => ({ id: 'r-1', message: message('m9', { Subject: 'Draft' }) }),
    };
    for (const tool of reads) {
      const { call, seen } = gmail(routes);
      json(await call(tool, argsFor[tool]));
      expect(seen.length, tool).toBeGreaterThan(0);
      expect(
        seen.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.url.pathname}`),
        tool,
      ).toEqual([]);
    }
  });

  it('sends the account token to Gmail and nowhere else, and never calls send', async () => {
    const { call, seen } = gmail({
      '/threads': () => ({ threads: [] }),
      '/labels': () => ({ labels: [] }),
      '/drafts': () => ({ id: 'r-1', message: { id: 'm1' } }),
    });
    await call('search_threads');
    await call('list_labels');
    await call('create_draft', { to: ['bo@example.com'], body: 'x' });
    for (const request of seen) {
      expect(request.url.href.startsWith(`${API}/`)).toBe(true);
      expect(request.auth).toBe(`Bearer ${TOKEN}`);
      expect(request.url.pathname).not.toMatch(/send|trash|delete|modify/);
    }
  });

  it('reports Gmail’s own error message, without the token', async () => {
    const { call } = gmail({
      '/labels': {
        status: 500,
        body: { error: { code: 500, message: 'Backend Error' } },
      },
    });
    const result = await call('list_labels');
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Gmail answered 500: Backend Error');
    expect(text(result)).not.toContain(TOKEN);
  });

  describe('an id that is not in this mailbox', () => {
    // The usual cause: an id found in one account, used with another. Gmail
    // answers 404 "Requested entity was not found", which tells the assistant
    // neither what went wrong nor what to do, so it may go and search the
    // wrong inbox. These answers send it back to the account that found the id.
    const notFound = {
      status: 404,
      body: { error: { code: 404, message: 'Requested entity was not found.' } },
    };

    it('says so for a message, and which account to use instead', async () => {
      const { call } = gmail({ '/messages/m1': notFound });
      const result = await call('get_message', { messageId: 'm1' });
      expect(result.isError).toBe(true);
      expect(text(result)).toBe(
        'There is no message "m1" in this account\'s mailbox. A Gmail message id only ' +
          'works with the account that found it: use the same account as the search that ' +
          'returned it.',
      );
    });

    it('says so for a thread', async () => {
      const { call } = gmail({ '/threads/t9': notFound });
      const result = await call('get_thread', { threadId: 't9' });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('There is no thread "t9" in this account\'s mailbox.');
    });

    it('drafts nothing for a reply to a message from another mailbox, and says why', async () => {
      const { call, seen } = gmail({ '/messages/m1': notFound });
      const result = await call('create_draft', {
        to: ['bo@example.com'],
        body: 'x',
        replyToMessageId: 'm1',
      });
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/^Nothing was drafted\. There is no message "m1"/);
      expect(seen.some((r) => r.url.pathname.endsWith('/drafts'))).toBe(false);
    });
  });

  it('asks for a reconnect when Gmail refuses the token', async () => {
    const { call } = gmail({
      '/labels': { status: 401, body: { error: { message: 'Invalid Credentials' } } },
    });
    expect(text(await call('list_labels'))).toContain('Reconnect the account');
  });

  it('refuses a tool it does not have, including names that exist on every object', async () => {
    const { call, seen } = gmail({});
    for (const tool of ['send_message', 'trash_thread', 'constructor', '__proto__', 'toString']) {
      const result = await call(tool);
      expect(result.isError, tool).toBe(true);
      expect(text(result), tool).toContain('has no tool');
    }
    expect(seen).toHaveLength(0);
  });

  it('refuses an argument of the wrong type instead of guessing', async () => {
    const { call, seen } = gmail({});
    expect(text(await call('search_threads', { query: 42 }))).toBe('query must be a string.');
    expect(text(await call('search_threads', { view: 'EVERYTHING' }))).toContain(
      'view must be one of',
    );
    expect(seen).toHaveLength(0);
  });
});
