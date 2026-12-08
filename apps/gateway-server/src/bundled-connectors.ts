/**
 * Every connector compiled into the gateway, in the order the catalog lists them.
 *
 * `buildDeps` registers a connector only when this install can use it. One that
 * brings its own OAuth client (Gmail) stays off until that client is configured,
 * because registering it would make `readStaticClients` refuse to boot a gateway
 * that only wanted Linear. `roster stdio` registers every connector here. A
 * directory is reading the tool list, not calling anything, so a connector that
 * needs setup on a real install is still part of what the directory should see.
 *
 * One array, so those two lists cannot drift.
 */

import { clickupConnector } from '@roster/connector-clickup';
import { cloudflareConnector } from '@roster/connector-cloudflare';
import { craftConnector } from '@roster/connector-craft';
import { gmailConnector } from '@roster/connector-gmail';
import { linearConnector } from '@roster/connector-linear';
import { notionConnector } from '@roster/connector-notion';
import type { ConnectorDefinition } from '@roster/connector-sdk';
import { stacklistConnector } from '@roster/connector-stacklist';

export const BUNDLED_CONNECTORS: readonly ConnectorDefinition[] = [
  linearConnector,
  cloudflareConnector,
  craftConnector,
  notionConnector,
  clickupConnector,
  stacklistConnector,
  gmailConnector,
];
