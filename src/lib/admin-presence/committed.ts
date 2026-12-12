/**
 * Read an administrator's COMMITTED credential, from outside the caller's
 * transaction.
 *
 * Why: a Payload sign-in authenticates against the row it read before its
 * transaction began. Before a sign-in binds a credential, the committed
 * credential must still be the one Payload authenticated (`hooks.ts`,
 * `bindOnLogin`). Inside the sign-in's own transaction, its own writes would
 * hide the committed version, so this reads it through a separate
 * connection, while the sign-in holds the row lock (nothing else can commit
 * a change to the row until it ends).
 *
 * A short-lived connection of its own, not the application pool: a
 * transaction waiting for a pool connection while holding one could exhaust
 * the pool. Bounded by connection and query timeouts. A plain read: it never
 * waits for a row lock. Anything that goes wrong reads as "unknown", and an
 * unknown answer refuses the binding.
 */
import pg from 'pg'

const TIMEOUT_MS = 3_000

export type CommittedCredential = { salt: unknown; hash: unknown }

export const readCommittedCredential = async (
  db: unknown,
  id: number,
): Promise<CommittedCredential | 'absent' | 'unknown'> => {
  const connectionString = (
    db as { poolOptions?: { connectionString?: unknown } }
  ).poolOptions?.connectionString
  if (typeof connectionString !== 'string') return 'unknown'

  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: TIMEOUT_MS,
    query_timeout: TIMEOUT_MS,
    application_name: 'sazejchytre-admin-credential',
  })
  // A connection error is reported through the awaited calls below.
  client.on('error', () => undefined)
  try {
    await client.connect()
    const { rows } = await client.query<{ salt: unknown; hash: unknown }>(
      'SELECT "salt", "hash" FROM "users" WHERE "id" = $1',
      [id],
    )
    const row = rows[0]

    return row ? { salt: row.salt, hash: row.hash } : 'absent'
  } catch {
    return 'unknown'
  } finally {
    await client.end().catch(() => undefined)
  }
}
