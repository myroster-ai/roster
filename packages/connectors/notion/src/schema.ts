/**
 * Schema pieces the Notion tools share.
 *
 * A read tool names the fields an assistant needs and lets the rest through
 * (`open`), so Notion's advanced options still work. A write tool lists every
 * field it takes and nothing else (`closed`): the gateway refuses an
 * undeclared argument on a write, so that nothing reaches Notion that the
 * approval prompt did not show.
 */

export const pageId = {
  type: 'string',
  description: 'Page ID (with or without dashes) or Notion URL.',
};
const schema =
  (additionalProperties: boolean) =>
  (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties,
  });
/** Reads: the named fields, plus anything else Notion accepts. */
export const open = schema(true);
/** Writes: exactly the named fields. */
export const closed = schema(false);
export const position = {
  type: 'object',
  description:
    'Where on a parent page: {"type": "start"}, {"type": "end"}, or ' +
    '{"type": "after_content", "anchor": "text copied from the page"}.',
};
