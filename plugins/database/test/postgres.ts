import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

export type TestPostgres = {
  /** A `postgres://` URL the real `pg` driver can connect to. */
  url: string
  /** Runs SQL straight against the database, bypassing the socket. */
  exec(sql: string): Promise<void>
  close(): Promise<void>
}

/**
 * An in-memory Postgres (PGlite) served over a pg-wire socket on a free port. PGlite is a single
 * backend session, so every connection shares one transaction state: keep tests on one database
 * sequential.
 */
export async function startPostgres(): Promise<TestPostgres> {
  const db = await PGlite.create()
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 8 })
  await server.start()
  return {
    url: `postgres://postgres@${server.getServerConn()}/postgres`,
    exec: async (sql) => void (await db.exec(sql)),
    async close() {
      await server.stop()
      await db.close()
    },
  }
}
