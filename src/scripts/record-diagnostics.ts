/**
 * Read-only diagnostics of the published record (D-020).
 *
 * Counts the existing rows that the SC-023 rules cannot vouch for, so the
 * owner can decide about them BEFORE the migrations run on production, and
 * check them again afterwards. It writes nothing, provably: every query runs
 * inside one `READ ONLY` transaction, which PostgreSQL itself refuses to
 * write in, and the transaction is rolled back at the end.
 *
 * It works on a database before and after the SC-023 migrations: counts that
 * need a column the database does not have yet are reported as `null` with
 * the reason, rather than guessed.
 *
 * Run it directly (it is deliberately not a package script):
 *
 *   node --no-deprecation --import tsx --env-file-if-exists=.env src/scripts/record-diagnostics.ts
 *
 * It reads only `DATABASE_URL`, so it can point at a restored copy without
 * the rest of the application environment. Output is JSON on stdout: the
 * time, the database identity, and each count with what it does and does not
 * count.
 */
/* eslint-disable no-console -- this is a CLI; stdout is its interface. */
import { pathToFileURL } from 'node:url'

import pg from 'pg'

type Count = {
  /** null when the database cannot answer it yet. */
  value: number | null
  counts: string
  doesNotCount: string
}

export type RecordDiagnostics = {
  readAt: string
  database: {
    name: string
    serverAddress: string | null
    serverPort: number | null
    version: string
    role: string
    /** The SC-022 disposable marker. Production must report false. */
    markedDisposable: boolean
  }
  schema: {
    snapshots: boolean
    startObservation: boolean
    corrections: boolean
  }
  counts: Record<string, Count>
}

const one = async (
  client: pg.ClientBase,
  text: string,
): Promise<Record<string, unknown>> =>
  ((await client.query(text)).rows[0] ?? {}) as Record<string, unknown>

const countOf = async (client: pg.ClientBase, text: string): Promise<number> =>
  Number((await one(client, text)).n ?? 0)

const hasColumn = async (
  client: pg.ClientBase,
  table: string,
  column: string,
): Promise<boolean> =>
  (
    await one(
      client,
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_schema = 'public' AND table_name = '${table}'
                         AND column_name = '${column}') AS present`,
    )
  ).present === true

/**
 * Run `work` inside a READ ONLY transaction and always roll it back. Any
 * write attempted inside fails with SQLSTATE 25006.
 */
export const withReadOnlyTransaction = async <T>(
  client: pg.ClientBase,
  work: () => Promise<T>,
): Promise<T> => {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    return await work()
  } finally {
    await client.query('ROLLBACK')
  }
}

/** Collect every count. The caller provides the read-only transaction. */
export const collectRecordDiagnostics = async (
  client: pg.ClientBase,
): Promise<RecordDiagnostics> => {
  const identity = await one(
    client,
    `SELECT clock_timestamp() AS read_at, current_database() AS name,
            inet_server_addr()::text AS address, inet_server_port() AS port,
            version() AS version, current_user AS role,
            current_database() ~ '^sc_fixture_[a-z0-9_]{1,40}$'
              AND pg_catalog.shobj_description(d.oid, 'pg_database')
                  = 'sazejchytre:disposable:v1:' || current_database() AS disposable
       FROM pg_catalog.pg_database d WHERE d.datname = current_database()`,
  )

  const snapshots = await hasColumn(
    client,
    'tip_selections',
    'snapshot_taken_at',
  )
  const startObservation = await hasColumn(
    client,
    'sporting_events',
    'start_observed_at',
  )
  const corrections =
    (
      await one(
        client,
        `SELECT to_regclass('public.tip_corrections') IS NOT NULL AS present`,
      )
    ).present === true

  const unavailable = (why: string): Count => ({
    value: null,
    counts: `not available on this database: ${why}`,
    doesNotCount: '',
  })

  // The earliest start a tip is judged against: the publication snapshot
  // once it exists, the live event before.
  const startOfLeg = snapshots
    ? 'COALESCE(s.snapshot_starts_at, e.starts_at)'
    : 'e.starts_at'

  const counts: Record<string, Count> = {
    publishedWithoutSelections: {
      value: await countOf(
        client,
        `SELECT count(*)::int AS n FROM "tips" t
          WHERE t.status::text <> 'DRAFT'
            AND NOT EXISTS (SELECT 1 FROM "tip_selections" s WHERE s.tip_id = t.id)`,
      ),
      counts: 'non-draft tips with no selection at all',
      doesNotCount: 'drafts',
    },
    settledWithPendingSelections: {
      value: await countOf(
        client,
        `SELECT count(DISTINCT t.id)::int AS n FROM "tips" t
           JOIN "tip_selections" s ON s.tip_id = t.id
          WHERE t.status::text = 'SETTLED' AND s.outcome::text = 'PENDING'`,
      ),
      counts:
        'SETTLED tips with at least one PENDING leg (the record cannot compute them)',
      doesNotCount:
        'PUBLISHED accumulators that are partly settled, which is normal',
    },
    voidedWithDecidedLegs: {
      value: await countOf(
        client,
        `SELECT count(DISTINCT t.id)::int AS n FROM "tips" t
           JOIN "tip_selections" s ON s.tip_id = t.id
          WHERE t.status::text = 'VOIDED'
            AND s.outcome::text IN ('WON', 'LOST', 'HALF_WON', 'HALF_LOST')`,
      ),
      counts: 'VOIDED tips with a leg decided won or lost',
      doesNotCount: 'VOIDED tips whose legs are all pending or void',
    },
    publishedAtOrAfterEarliestStart: {
      value: await countOf(
        client,
        `SELECT count(*)::int AS n FROM "tips" t
          WHERE t.status::text <> 'DRAFT' AND t.published_at IS NOT NULL
            AND t.published_at >= (SELECT min(${startOfLeg}) FROM "tip_selections" s
                                     JOIN "sporting_events" e ON e.id = s.sporting_event_id
                                    WHERE s.tip_id = t.id)`,
      ),
      counts: snapshots
        ? 'published tips whose publication time is at or after the earliest start recorded in their snapshot'
        : 'published tips whose publication time is at or after the CURRENT earliest start (no snapshot yet; a later reschedule can hide or create a case)',
      doesNotCount: 'drafts',
    },
    publishedWithLegDecidedBeforePublication: {
      value: await countOf(
        client,
        `SELECT count(DISTINCT t.id)::int AS n FROM "tips" t
           JOIN "tip_selections" s ON s.tip_id = t.id
          WHERE t.status::text <> 'DRAFT' AND t.published_at IS NOT NULL
            AND s.settled_at IS NOT NULL AND s.settled_at <= t.published_at`,
      ),
      counts:
        'published tips with a leg whose settled_at is at or before the publication time',
      doesNotCount: 'legs decided without a settled_at, which cannot be dated',
    },
    implausiblePublicationTiming: {
      value: await countOf(
        client,
        `SELECT count(*)::int AS n FROM "tips" t
          WHERE t.status::text <> 'DRAFT'
            AND (t.published_at IS NULL
                 OR t.published_at > clock_timestamp()
                 OR t.published_at < t.created_at
                 OR (t.public_at IS NOT NULL AND t.public_at < t.published_at))`,
      ),
      counts:
        'published tips with no publication time, one in the future, one before the row was created, or public_at before it',
      doesNotCount:
        'how long a publishing transaction stayed open; PostgreSQL keeps no commit time unless track_commit_timestamp is on',
    },
    eventIdentityChangedSincePublication: snapshots
      ? {
          value: await countOf(
            client,
            `SELECT count(DISTINCT e.id)::int AS n FROM "tip_selections" s
               JOIN "tips" t ON t.id = s.tip_id
               JOIN "sporting_events" e ON e.id = s.sporting_event_id
               JOIN "competitions" c ON c.id = e.competition_id
              WHERE t.status::text <> 'DRAFT' AND s.snapshot_taken_at IS NOT NULL
                AND (s.snapshot_home_name IS DISTINCT FROM e.home_name
                     OR s.snapshot_away_name IS DISTINCT FROM e.away_name
                     OR s.snapshot_starts_at IS DISTINCT FROM e.starts_at
                     OR s.snapshot_competition_name IS DISTINCT FROM c.name)`,
          ),
          counts:
            'events whose live team names, start or competition name now differ from the snapshot of a published tip (allowed edits; the record keeps the snapshot)',
          doesNotCount: 'status, score and provider-id writes',
        }
      : {
          value: await countOf(
            client,
            `SELECT count(DISTINCT e.id)::int AS n FROM "sporting_events" e
               JOIN "tip_selections" s ON s.sporting_event_id = e.id
               JOIN "tips" t ON t.id = s.tip_id
              WHERE t.status::text <> 'DRAFT' AND t.published_at IS NOT NULL
                AND e.updated_at > t.published_at
                AND e.status::text = 'SCHEDULED' AND e.final_score IS NULL`,
          ),
          counts:
            'events edited after a dependent tip was published and still SCHEDULED with no score, so the edit was not a status or score write',
          doesNotCount:
            'edits of events that have since started, finished or been scored; without a snapshot those cannot be told apart from score writes',
        },
    competitionOrSportRenamedSincePublication: snapshots
      ? {
          value: await countOf(
            client,
            `SELECT count(*)::int AS n FROM (
               SELECT DISTINCT 'c' || c.id FROM "tip_selections" s
                 JOIN "tips" t ON t.id = s.tip_id
                 JOIN "sporting_events" e ON e.id = s.sporting_event_id
                 JOIN "competitions" c ON c.id = e.competition_id
                WHERE t.status::text <> 'DRAFT' AND s.snapshot_taken_at IS NOT NULL
                  AND s.snapshot_competition_name IS DISTINCT FROM c.name
               UNION
               SELECT DISTINCT 's' || sp.id FROM "tips" t
                 JOIN "sports" sp ON sp.id = t.sport_id
                WHERE t.status::text <> 'DRAFT' AND t.snapshot_taken_at IS NOT NULL
                  AND (t.snapshot_sport_name IS DISTINCT FROM sp.name
                       OR t.snapshot_sport_code IS DISTINCT FROM sp.code)) x`,
          ),
          counts:
            'competitions and sports whose live name differs from a published snapshot',
          doesNotCount: 'rows no published tip depends on',
        }
      : {
          value: await countOf(
            client,
            `SELECT count(*)::int AS n FROM (
               SELECT DISTINCT 'c' || c.id FROM "competitions" c
                 JOIN "sporting_events" e ON e.competition_id = c.id
                 JOIN "tip_selections" s ON s.sporting_event_id = e.id
                 JOIN "tips" t ON t.id = s.tip_id
                WHERE t.status::text <> 'DRAFT' AND t.published_at IS NOT NULL
                  AND c.updated_at > t.published_at
               UNION
               SELECT DISTINCT 's' || sp.id FROM "sports" sp
                 JOIN "tips" t ON t.sport_id = sp.id
                WHERE t.status::text <> 'DRAFT' AND t.published_at IS NOT NULL
                  AND sp.updated_at > t.published_at) x`,
          ),
          counts:
            'competitions and sports updated after a dependent tip was published (no snapshot yet: any update, including a sort order)',
          doesNotCount: 'rows no published tip depends on',
        },
    reconstructedSnapshots: snapshots
      ? {
          value: await countOf(
            client,
            `SELECT count(*)::int AS n FROM "tip_selections" WHERE snapshot_reconstructed`,
          ),
          counts:
            'selections whose snapshot was copied from live data by the migration, not recorded at publication',
          doesNotCount: 'snapshots written at publication',
        }
      : unavailable('the snapshot columns do not exist yet'),
    eventsObservedStarted: startObservation
      ? {
          value: await countOf(
            client,
            `SELECT count(*)::int AS n FROM "sporting_events" WHERE start_observed_at IS NOT NULL`,
          ),
          counts: 'events recorded as started or finished at least once',
          doesNotCount:
            'events whose start time has passed without a LIVE or FINISHED status',
        }
      : unavailable('the start observation column does not exist yet'),
    corrections: corrections
      ? {
          value: await countOf(
            client,
            `SELECT count(*)::int AS n FROM "tip_corrections"`,
          ),
          counts: 'recorded corrections of a published result',
          doesNotCount: 'ordinary first settlement',
        }
      : unavailable('the corrections table does not exist yet'),
    fixtureMarkedPublished: {
      value: await countOf(
        client,
        `SELECT count(*)::int AS n FROM "tips"
          WHERE status::text <> 'DRAFT' AND seed_marker IS NOT NULL`,
      ),
      counts:
        'published tips carrying a fixture seed marker; must be 0 on production',
      doesNotCount: 'fixture drafts',
    },
  }

  return {
    readAt:
      identity.read_at instanceof Date
        ? identity.read_at.toISOString()
        : String(identity.read_at),
    database: {
      name: String(identity.name),
      serverAddress: (identity.address as string | null) ?? null,
      serverPort:
        identity.port === null || identity.port === undefined
          ? null
          : Number(identity.port),
      version: String(identity.version),
      role: String(identity.role),
      markedDisposable: identity.disposable === true,
    },
    schema: { snapshots, startObservation, corrections },
    counts,
  }
}

const main = async (): Promise<void> => {
  const connectionString = process.env.DATABASE_URL

  if (!connectionString) {
    throw new Error('DATABASE_URL is required.')
  }

  const client = new pg.Client({ connectionString })
  await client.connect()

  try {
    const report = await withReadOnlyTransaction(client, () =>
      collectRecordDiagnostics(client),
    )
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await client.end()
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
}
