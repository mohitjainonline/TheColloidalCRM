export { HttpError, datastoreUnavailable } from './errors.js';
export { uuidv7 } from './ids.js';
export { defineManifest, manifestSchema, type AppManifest, type AppManifestInput } from './manifest.js';

export { signToken, verifyToken, generateKeyPair, keyFromEnv, TokenError, type InternalClaims, type ClaimsInput, type KeyInput, type VerifyExpect } from './auth/tokens.js';
export { contextFromClaims, requirePerm, type TenantContext } from './auth/context.js';
export { visibleUsers, seesUser, switchOn, packId, unpackId, packVisible, unpackVisible, type VisSubject } from './auth/visibility.js';

export type { Engine, StoreConfig, Db, EngineAdapter, StoreResolver, StoreHealth } from './store/types.js';
export { PostgresAdapter, isConnectionError, type BreakerOptions } from './store/postgres.js';
export { loadMigrations, checkPrefixes, migrate, schemaVersion, type Migration } from './store/migrations.js';
export { loadSheetsMigrations, checkSheetsMigration, planMigration as planSheetsMigration, bookkeepingTabs as sheetsBookkeepingTabs, META_TAB as SHEETS_META_TAB, META_COLUMNS as SHEETS_META_COLUMNS, type SheetsMigration, type SheetsState, type SheetsTab } from './store/sheets-layout.js';
export { StoreManager, TenantStore, staticResolver, defaultAdapterFor, defaultMigratorFor, type Tx, type RecordsTx, type StoreManagerOptions } from './store/manager.js';
export { defineSchema, tableOf, type Schema, type SchemaStep, type TableDef, type ColType, type ColumnDef, type Table, type Column } from './records/schema.js';
export { RecordConflict, condOf, type Records, type Row, type Value, type Where, type Cond, type FindOptions, type Patch } from './records/api.js';
export { sqlRecords, schemaMigrations, postgresDialect, mysqlDialect, mssqlDialect, type SqlDialect } from './records/sql.js';
export { MssqlAdapter, toNamedParams, mssqlConfig, type MssqlConnection } from './store/mssql.js';
export { MongoStore, mongoClientFor, mongoSupportsTransactions, atScale, NOT_REPLICA_SET, type MongoConnection } from './records/mongo.js';
export { MySqlAdapter, toQuestionMarks } from './store/mysql.js';
export { copyRecords, storeFingerprint, checksum as rowsChecksum, type CopyReport } from './records/copy.js';
export { moveFingerprint, moveImport, type MoveTable } from './records/move.js';
export { SheetsStore, sheetsMigrations } from './records/sheets.js';
export { SheetsClient, type SheetsClientOptions } from './records/sheets-client.js';
export { bookkeepingTables, withBookkeeping } from './records/bookkeeping.js';

export { writeOutbox, drainOutbox, OutboxPoller, type OutgoingEvent, type OutboxPollerOptions } from './events/outbox.js';
export { consumeOnce, consumeOnceRecords, type IncomingEvent, type EventHandler, type RecordsEventHandler } from './events/consumer.js';

export { CoreClient, coreResolver, type CoreClientOptions, type CallOptions, type CoreCustomer, type CustomerInput, type CoreProduct, type ProductInput, type QuoteLine, type CoreWorkspace, type CoreConnection, type CoreMatch, type CoreTeam } from './client/core-client.js';
export { createAppServer, INTERNAL_HEADER, type AppServerOptions } from './server/app-server.js';
export { startSaga, SagaRunner, SagaFail, isPermanent, type SagaDefinition, type SagaStep, type SagaContext, type SagaStatus, type SagaRunnerOptions } from './saga/saga.js';
