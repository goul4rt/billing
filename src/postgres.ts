import { fromPostgresJs, sqlStore } from './sql.ts';
import type { Store } from './types.ts';

/** Store em Postgres com postgres.js (compatível com a v0.1). Tabelas em `billing.*`: ver schema.sql. */
export function postgresStore(sql: unknown): Store {
  return sqlStore(fromPostgresJs(sql));
}
