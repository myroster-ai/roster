export * as schema from './schema';
export * from './schema';
export * from './client';
export * from './account-directory';
export * from './account-store';
export * from './rls-posture';
export * from './client-registry';
export * from './passkey-store';
export * from './migrate';
export { UniqueViolationError, driverErrors, toDriverError } from './query-errors';
/** The name before passkeys shared it with the account directory. */
export { UniqueViolationError as DirectoryUniqueViolationError } from './query-errors';
