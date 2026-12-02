export { HttpError, datastoreUnavailable } from './errors.js';
export { uuidv7 } from './ids.js';
export { defineManifest, manifestSchema, type AppManifest, type AppManifestInput } from './manifest.js';

export { signToken, verifyToken, generateKeyPair, keyFromEnv, TokenError, type InternalClaims, type ClaimsInput, type KeyInput, type VerifyExpect } from './auth/tokens.js';
export { contextFromClaims, requirePerm, type TenantContext } from './auth/context.js';

export type { Engine, StoreConfig, Db, EngineAdapter, StoreResolver, StoreHealth } from './store/types.js';
export { PostgresAdapter, isConnectionError, type BreakerOptions } from './store/postgres.js';
export { loadMigrations, checkPrefixes, migrate, schemaVersion, type Migration } from './store/migrations.js';
export { loadSheetsMigrations, checkSheetsMigration, planMigration as planSheetsMigration, bookkeepingTabs as sheetsBookkeepingTabs, META_TAB as SHEETS_META_TAB, META_COLUMNS as SHEETS_META_COLUMNS, type SheetsMigration, type SheetsState, type SheetsTab } from './store/sheets-layout.js';
export { StoreManager, TenantStore, staticResolver, defaultAdapterFor, defaultMigratorFor, type Tx, type StoreManagerOptions } from './store/manager.js';

export { writeOutbox, drainOutbox, OutboxPoller, type OutgoingEvent, type OutboxPollerOptions } from './events/outbox.js';
export { consumeOnce, type IncomingEvent, type EventHandler } from './events/consumer.js';

export { CoreClient, coreResolver, type CoreClientOptions, type CallOptions, type CoreCustomer, type CustomerInput, type CoreProduct, type ProductInput, type QuoteLine, type CoreWorkspace, type CoreConnection, type CoreMatch } from './client/core-client.js';
export { createAppServer, INTERNAL_HEADER, type AppServerOptions } from './server/app-server.js';
export { startSaga, SagaRunner, SagaFail, isPermanent, type SagaDefinition, type SagaStep, type SagaContext, type SagaStatus, type SagaRunnerOptions } from './saga/saga.js';
