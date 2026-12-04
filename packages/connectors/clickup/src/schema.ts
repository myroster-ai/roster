/**
 * Schema pieces the ClickUp tools share.
 *
 * A read tool names the fields an assistant needs and lets the rest through
 * (`open`), so ClickUp's other options still work. A write tool lists every
 * field it takes and nothing else (`closed`): the gateway refuses an
 * undeclared argument on a write, so that nothing reaches ClickUp that the
 * approval prompt did not show.
 */

const schema =
  (additionalProperties: boolean) =>
  (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties,
  });
/** Reads: the named fields, plus anything else ClickUp accepts. */
export const open = schema(true);
/** Writes: exactly the named fields. */
export const closed = schema(false);

export const workspaceId = {
  type: 'string',
  description: 'Workspace ID (digits). Only needed when this account covers several workspaces.',
};
export const taskId = {
  type: 'string',
  description: "Task ID, or a custom ID such as 'DEV-1234'.",
};
export const strings = (description: string) => ({
  type: 'array',
  items: { type: 'string' },
  description,
});
export const people = strings('"me", emails, usernames or user IDs.');
export const date = (what: string) => ({
  type: 'string',
  description:
    `${what}, YYYY-MM-DD or YYYY-MM-DD HH:MM. For "today" or "tomorrow", call ` +
    'clickup_get_user first: its current_time is in the account’s own timezone.',
});
