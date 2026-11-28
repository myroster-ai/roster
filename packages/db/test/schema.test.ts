import { describe, it, expect } from 'vitest';
import { auditLog, connectedAccounts, oauthClients, tokenRefreshLog } from '../src/schema';

describe('connected_accounts schema', () => {
  it('is owner-scoped and carries lease/version columns', () => {
    expect(connectedAccounts.ownerId).toBeDefined();
    expect(connectedAccounts.alias).toBeDefined();
    expect(connectedAccounts.tokenVersion).toBeDefined();
    expect(connectedAccounts.refreshLeaseUntil).toBeDefined();
    expect(connectedAccounts.kmsKeyVersion).toBeDefined();
    expect(connectedAccounts.deletedAt).toBeDefined();
  });

  it('stores only encrypted token material, never a plaintext column', () => {
    const cols = Object.keys(connectedAccounts);
    expect(cols).toContain('encRefreshToken');
    expect(cols).not.toContain('refreshToken');
    expect(cols).not.toContain('accessToken');
  });

  it('has the refresh log, the audit log and the client registry', () => {
    expect(tokenRefreshLog.outcome).toBeDefined();
    expect(auditLog.ownerId).toBeDefined();
    expect(oauthClients.redirectUri).toBeDefined();
  });

  it('keeps tokens and tool arguments out of the audit log', () => {
    // `detail` is jsonb, which makes it exactly the field someone would be
    // tempted to widen. Nothing token-shaped has a column to live in.
    const cols = Object.keys(auditLog).join(' ').toLowerCase();
    expect(cols).not.toMatch(/token|secret|argument/);
  });
});
