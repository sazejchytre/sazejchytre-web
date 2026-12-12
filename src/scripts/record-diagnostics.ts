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
 *   node --no-deprecation --import tsx --env-file-if-exists=.env src/scripts/record-diagnostics.ts [--mode=...]
 *
 * It reads only `DATABASE_URL` (and, for `compare`, `COMPARE_DATABASE_URL`),
 * so it can point at a restored copy without the rest of the application
 * environment. Every mode runs in `READ ONLY` transactions (SQLSTATE 25006
 * on any write) that are rolled back.
 *
 * Modes (D-025, assignment 14.10; the runbook entries are in
 * `docs/DATABASE.md`):
 *
 *   --mode=record    (default) the D-020 counts as JSON; exit 0.
 *   --mode=health    observer health, as the owner: exit 0 ok, 10 stale
 *                    heartbeat, 11 failed or missing runs, 12 backlog beyond
 *                    2 x interval, 13 configuration, privilege or run-bound
 *                    finding, 16 recovery in progress, 2 cannot connect.
 *                    Optional --window-seconds=<n> (default 900) for 11.
 *   --mode=recovery  exit 0 only when the latest restore is reconciled in all
 *                    five areas with a clean comparison; 17 otherwise.
 *   --mode=compare   the restored database against COMPARE_DATABASE_URL, the
 *                    read-only pre-restore state: exit 14 when evidence or a
 *                    published record is missing or different, 15 when only
 *                    accounts or billing differ (by id and status), else 0.
 *
 * Each non-record mode prints one line naming the runbook entry, then JSON.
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

/* -------------------------------------------------------------------------- */
/* Observer health, recovery status and restore comparison (D-025)            */
/* -------------------------------------------------------------------------- */

/** The production column of assignment 14.2; see `record_settings`. */
export const PRODUCTION_SETTINGS = {
  observer_interval_seconds: 15,
  observer_run_bound_seconds: 10,
  publication_margin_seconds: 120,
  heartbeat_max_age_seconds: 60,
  gap_tolerance_seconds: 45,
  postponement_notice_seconds: 3600,
  fixture_run_delay_ms: 0,
} as const

/** Each exit code with the runbook entry in `docs/DATABASE.md` it names. */
export const HEALTH_EXITS = {
  0: 'ok',
  10: 'observer-stale-heartbeat',
  11: 'observer-missed-runs',
  12: 'observer-backlog',
  13: 'observer-configuration',
  16: 'recovery-in-progress',
  2: 'cannot-connect',
} as const

export type HealthExit = keyof typeof HEALTH_EXITS

export type ObserverHealth = {
  readAt: string
  exit: HealthExit
  runbook: (typeof HEALTH_EXITS)[HealthExit]
  /** Every condition found, not only the one that decided the exit. */
  findings: { exit: HealthExit; detail: string }[]
  lastRunFinishedAt: string | null
  markedDisposable: boolean
}

const numberOf = (value: unknown): number => Number(value ?? 0)

/**
 * Observer health. Run as the owner (it reads the settings and the runs),
 * inside `withReadOnlyTransaction`. The exit is the most severe finding, in
 * this order: 16, 13, 10, 11, 12, else 0.
 */
export const collectObserverHealth = async (
  client: pg.ClientBase,
  { windowSeconds = 900 }: { windowSeconds?: number } = {},
): Promise<ObserverHealth> => {
  const findings: ObserverHealth['findings'] = []
  const base = await one(
    client,
    `SELECT clock_timestamp() AS read_at, sc023_is_disposable_database() AS disposable,
            (SELECT max(finished_at) FROM observer_runs) AS last_finished
       FROM record_settings WHERE id = 1`,
  )
  const settings = await one(client, `SELECT * FROM record_settings WHERE id = 1`)
  const disposable = base.disposable === true
  const interval = numberOf(settings.observer_interval_seconds)
  const bound = numberOf(settings.observer_run_bound_seconds)

  // 16: a recovery is in progress.
  if (settings.writes_frozen === true) {
    findings.push({ exit: 16, detail: 'writes_frozen is set' })
  }

  // 13: configuration and privileges.
  if (!disposable) {
    for (const [key, expected] of Object.entries(PRODUCTION_SETTINGS)) {
      if (numberOf(settings[key]) !== expected) {
        findings.push({
          exit: 13,
          detail: `${key} is ${String(settings[key])}, production is ${expected}`,
        })
      }
    }
    const fixtureRows = await countOf(
      client,
      `SELECT count(*) AS n FROM record_observations WHERE basis = 'FIXTURE'`,
    )
    if (fixtureRows > 0) {
      findings.push({ exit: 13, detail: `${fixtureRows} FIXTURE observation(s) outside a disposable database` })
    }
  }

  const { rows: forbidden } = await client.query(
    `WITH runtime AS (
       SELECT r.oid, r.rolname FROM pg_catalog.pg_roles r
        WHERE NOT r.rolsuper AND r.rolname !~ '^pg_'
          -- The owner and every role that can act as it (the migrator) are not the runtime.
          AND NOT pg_catalog.pg_has_role(r.oid, (SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'public.tips'::regclass), 'MEMBER')
          AND pg_catalog.has_table_privilege(r.oid, 'public.tips', 'INSERT')
     ), observer AS (
       SELECT r.oid FROM pg_catalog.pg_roles r
        WHERE NOT r.rolsuper
          AND NOT pg_catalog.pg_has_role(r.oid, (SELECT proowner FROM pg_catalog.pg_proc WHERE oid = 'public.observe_records()'::regprocedure), 'MEMBER')
          AND pg_catalog.has_function_privilege(r.oid, 'public.observe_records()', 'EXECUTE')
          AND NOT pg_catalog.has_table_privilege(r.oid, 'public.tips', 'INSERT')
     )
     SELECT rt.rolname, x.what FROM runtime rt
     CROSS JOIN LATERAL (
       SELECT 'any privilege on ' || t AS what
         FROM unnest(ARRAY['observer_runs', 'record_settings', 'observer_run_lock']) t
        WHERE pg_catalog.has_table_privilege(rt.oid, 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       UNION ALL
       SELECT p || ' on ' || t
         FROM unnest(ARRAY['record_observations', 'cancellation_applications', 'event_history', 'restoration_log']) t,
              unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
        WHERE pg_catalog.has_table_privilege(rt.oid, 'public.' || t, p)
       UNION ALL
       SELECT 'EXECUTE on observe_records()'
        WHERE pg_catalog.has_function_privilege(rt.oid, 'public.observe_records()', 'EXECUTE')
       UNION ALL
       SELECT 'membership of an observer role'
        WHERE EXISTS (SELECT 1 FROM observer o WHERE o.oid <> rt.oid AND pg_catalog.pg_has_role(rt.oid, o.oid, 'MEMBER'))
     ) x`,
  )
  for (const row of forbidden) {
    findings.push({ exit: 13, detail: `runtime role ${String(row.rolname)} has ${String(row.what)}` })
  }

  const badRuns = await countOf(
    client,
    `SELECT count(*) AS n FROM observer_runs r, record_settings s
      WHERE s.id = 1
        AND (r.statement_timeout::interval <> make_interval(secs => s.observer_run_bound_seconds)
             OR (r.transaction_timeout IS NOT NULL
                 AND r.transaction_timeout::interval <> make_interval(secs => s.observer_run_bound_seconds)))`,
  )
  if (badRuns > 0) {
    findings.push({ exit: 13, detail: `${badRuns} run row(s) recorded effective timeouts that differ from B (${bound}s)` })
  }

  // 10: the heartbeat.
  const stale = await one(
    client,
    `SELECT COALESCE(max(r.finished_at) < clock_timestamp() - make_interval(secs => s.heartbeat_max_age_seconds), true) AS stale
       FROM record_settings s LEFT JOIN observer_runs r ON true WHERE s.id = 1 GROUP BY s.heartbeat_max_age_seconds`,
  )
  if (stale.stale === true) {
    findings.push({ exit: 10, detail: 'the last completed run is older than heartbeat_max_age_seconds' })
  }

  // 11: failed or missing runs: pg_cron's own record where readable,
  // otherwise the gaps between completed runs in the window.
  const cron = await one(
    client,
    `SELECT to_regclass('cron.job_run_details') IS NOT NULL
            AND has_table_privilege('cron.job_run_details', 'SELECT') AS readable`,
  )
  if (cron.readable === true) {
    const failed = await countOf(
      client,
      `SELECT count(*) AS n FROM cron.job_run_details
        WHERE status <> 'succeeded' AND command ILIKE '%observe_records%'
          AND start_time >= clock_timestamp() - make_interval(secs => ${Math.trunc(windowSeconds)})`,
    )
    if (failed > 0) findings.push({ exit: 11, detail: `${failed} failed observer job run(s) in cron.job_run_details` })
  }
  const gaps = await countOf(
    client,
    `SELECT count(*) AS n FROM (
       SELECT r.scan_started_at - lag(r.scan_started_at) OVER (ORDER BY r.run_id) AS gap
         FROM observer_runs r
        WHERE r.scan_started_at >= clock_timestamp() - make_interval(secs => ${Math.trunc(windowSeconds)})
     ) g, record_settings s
     WHERE s.id = 1 AND g.gap > make_interval(secs => s.gap_tolerance_seconds)`,
  )
  if (gaps > 0) findings.push({ exit: 11, detail: `${gaps} gap(s) beyond the tolerance between completed runs` })

  // 12: backlog beyond 2 × interval.
  const backlog = await one(
    client,
    `SELECT
       (SELECT count(*) FROM tips t WHERE t.status::text <> 'DRAFT'
           AND t.published_at < clock_timestamp() - make_interval(secs => 2 * ${interval})
           AND NOT EXISTS (SELECT 1 FROM record_observations o WHERE o.subject_kind = 'PUBLICATION' AND o.tip_id = t.id)) AS publications,
       (SELECT count(*) FROM tip_audit_events a WHERE a.type::text = 'CANCELLATION_REQUESTED'
           AND a.recorded_at < clock_timestamp() - make_interval(secs => 2 * ${interval})
           AND NOT EXISTS (SELECT 1 FROM record_observations o WHERE o.subject_kind = 'CANCELLATION_REQUEST' AND o.audit_event_id = a.id)) AS requests,
       (SELECT count(*) FROM record_observations o WHERE o.subject_kind = 'CANCELLATION_REQUEST' AND o.decision = 'ACCEPTED'
           AND o.observed_at < clock_timestamp() - make_interval(secs => 2 * ${interval})
           AND NOT EXISTS (SELECT 1 FROM cancellation_applications c WHERE c.tip_id = o.tip_id)) AS unapplied`,
  )
  for (const [key, label] of [
    ['publications', 'unobserved publication(s)'],
    ['requests', 'unobserved cancellation request(s)'],
    ['unapplied', 'accepted cancellation(s) not applied'],
  ] as const) {
    const n = numberOf(backlog[key])
    if (n > 0) findings.push({ exit: 12, detail: `${n} ${label} beyond 2 x interval` })
  }

  const order: HealthExit[] = [16, 13, 10, 11, 12]
  const exit = order.find((code) => findings.some((f) => f.exit === code)) ?? 0

  return {
    readAt: new Date(base.read_at as Date).toISOString(),
    exit,
    runbook: HEALTH_EXITS[exit],
    findings,
    lastRunFinishedAt:
      base.last_finished instanceof Date ? base.last_finished.toISOString() : null,
    markedDisposable: disposable,
  }
}

const AREAS = ['PUBLICATION_EVIDENCE', 'ACCOUNTS', 'SUBSCRIPTIONS', 'PAYMENTS', 'INVOICES'] as const

export type RecoveryStatus = {
  exit: 0 | 17
  restoreId: number | null
  missing: string[]
}

/**
 * Recovery status: exit 0 only when the latest restore has a RECONCILED
 * entry for each of the five areas and the latest publication-evidence entry
 * records a clean comparison (exit 0). With no restore recorded, 0.
 */
export const collectRecoveryStatus = async (
  client: pg.ClientBase,
): Promise<RecoveryStatus> => {
  const started = await one(
    client,
    `SELECT max(id) AS id FROM restoration_log WHERE entry_kind = 'RESTORE_STARTED'`,
  )
  if (started.id === null || started.id === undefined) {
    return { exit: 0, restoreId: null, missing: [] }
  }

  const { rows } = await client.query(
    `SELECT DISTINCT ON (area) area, comparison_exit FROM restoration_log
      WHERE entry_kind = 'RECONCILED' AND id > $1 ORDER BY area, id DESC`,
    [started.id],
  )
  const latest = new Map(rows.map((row) => [String(row.area), row.comparison_exit]))
  const missing: string[] = AREAS.filter((area) => !latest.has(area))
  if (latest.has('PUBLICATION_EVIDENCE') && latest.get('PUBLICATION_EVIDENCE') !== 0) {
    missing.push('a clean PUBLICATION_EVIDENCE comparison (exit 0)')
  }

  return { exit: missing.length === 0 ? 0 : 17, restoreId: Number(started.id), missing }
}

/** What the restore comparison reads, by key and content hash. */
const EVIDENCE_SETS: Record<string, string> = {
  tips: `SELECT id::text AS k, md5(row_to_json(t)::text) AS h FROM tips t WHERE status::text <> 'DRAFT'`,
  tip_selections: `SELECT s.id::text AS k, md5(row_to_json(s)::text) AS h FROM tip_selections s
                    JOIN tips t ON t.id = s.tip_id WHERE t.status::text <> 'DRAFT'`,
  tip_audit_events: `SELECT id::text AS k, md5(row_to_json(t)::text) AS h FROM tip_audit_events t`,
  tip_corrections: `SELECT id::text AS k, md5(row_to_json(t)::text) AS h FROM tip_corrections t`,
  record_observations: `SELECT id::text AS k, md5(row_to_json(t)::text) AS h FROM record_observations t`,
  cancellation_applications: `SELECT id::text AS k, md5(row_to_json(t)::text) AS h FROM cancellation_applications t`,
  observer_runs: `SELECT run_id::text AS k, md5(row_to_json(t)::text) AS h FROM observer_runs t`,
  event_history: `SELECT id::text AS k, md5(row_to_json(t)::text) AS h FROM event_history t`,
  restoration_log: `SELECT id::text AS k, md5(row_to_json(t)::text) AS h FROM restoration_log t`,
}

/** Accounts and billing: by id and status only. */
const BILLING_SETS: Record<string, string> = {
  users: `SELECT id::text AS k, '' AS h FROM users`,
  auth_user: `SELECT id::text AS k, '' AS h FROM auth."user"`,
  customers: `SELECT id::text AS k, '' AS h FROM customers`,
  subscriptions: `SELECT id::text AS k, status::text AS h FROM subscriptions`,
  invoices: `SELECT id::text AS k, status::text AS h FROM invoices`,
  credit_notes: `SELECT id::text AS k, '' AS h FROM credit_notes`,
  disputes: `SELECT id::text AS k, status::text AS h FROM disputes`,
  entitlement_grants: `SELECT id::text AS k, '' AS h FROM entitlement_grants`,
  webhook_events: `SELECT id::text AS k, '' AS h FROM webhook_events`,
}

export type RestoreComparison = {
  exit: 0 | 14 | 15
  /** Per set: rows of the reference that are missing or differ in the current database. */
  evidence: Record<string, { missing: string[]; different: string[] }>
  billing: Record<string, { missing: string[]; different: string[] }>
}

const compareSet = async (
  current: pg.ClientBase,
  reference: pg.ClientBase,
  text: string,
) => {
  const read = async (client: pg.ClientBase) =>
    new Map((await client.query(text)).rows.map((row) => [String(row.k), String(row.h)]))
  const now = await read(current)
  const before = await read(reference)
  const missing: string[] = []
  const different: string[] = []
  for (const [key, hash] of before) {
    if (!now.has(key)) missing.push(key)
    else if (now.get(key) !== hash) different.push(key)
  }
  return { missing, different }
}

/**
 * Compare the current (restored) database with a read-only connection that
 * holds the pre-restore state. Rows only the current database has (the
 * restore's own log entries) are not a difference. Exit 14 when any evidence
 * or published record is missing or different; else 15 when accounts or
 * billing differ; else 0. Both run inside read-only transactions.
 */
export const compareRestore = async (
  current: pg.ClientBase,
  reference: pg.ClientBase,
): Promise<RestoreComparison> => {
  const evidence: RestoreComparison['evidence'] = {}
  const billing: RestoreComparison['billing'] = {}
  for (const [name, text] of Object.entries(EVIDENCE_SETS)) {
    evidence[name] = await compareSet(current, reference, text)
  }
  for (const [name, text] of Object.entries(BILLING_SETS)) {
    billing[name] = await compareSet(current, reference, text)
  }
  const differs = (sets: RestoreComparison['evidence']) =>
    Object.values(sets).some((set) => set.missing.length > 0 || set.different.length > 0)

  return {
    exit: differs(evidence) ? 14 : differs(billing) ? 15 : 0,
    evidence,
    billing,
  }
}

type Mode = 'record' | 'health' | 'recovery' | 'compare'

const modeOf = (argv: readonly string[]): Mode => {
  const flag = argv.find((arg) => arg.startsWith('--mode='))
  const mode = flag ? flag.slice('--mode='.length) : 'record'
  if (mode === 'record' || mode === 'health' || mode === 'recovery' || mode === 'compare') {
    return mode
  }
  throw new Error(`unknown --mode=${mode}; use record, health, recovery or compare`)
}

const connect = async (connectionString: string): Promise<pg.Client> => {
  const client = new pg.Client({ connectionString })
  await client.connect()
  return client
}

/** One line naming the runbook entry, then the JSON, then the exit code. */
const report = (line: string, body: unknown, exit: number): void => {
  console.log(line)
  console.log(JSON.stringify(body, null, 2))
  process.exitCode = exit
}

const main = async (): Promise<void> => {
  const mode = modeOf(process.argv.slice(2))
  const connectionString = process.env.DATABASE_URL

  if (!connectionString) {
    throw new Error('DATABASE_URL is required.')
  }

  let client: pg.Client
  try {
    client = await connect(connectionString)
  } catch (error) {
    // Health exit 2, and the same for every other mode: nothing was read.
    report('observer-health: cannot-connect (exit 2)', { error: String(error) }, 2)
    return
  }

  try {
    if (mode === 'record') {
      const result = await withReadOnlyTransaction(client, () =>
        collectRecordDiagnostics(client),
      )
      console.log(JSON.stringify(result, null, 2))
      return
    }

    if (mode === 'health') {
      const windowArg = process.argv.find((arg) => arg.startsWith('--window-seconds='))
      const windowSeconds = windowArg ? Number(windowArg.split('=')[1]) : undefined
      const health = await withReadOnlyTransaction(client, () =>
        collectObserverHealth(client, windowSeconds ? { windowSeconds } : {}),
      )
      report(`observer-health: ${health.runbook} (exit ${health.exit})`, health, health.exit)
      return
    }

    if (mode === 'recovery') {
      const status = await withReadOnlyTransaction(client, () => collectRecoveryStatus(client))
      report(
        status.exit === 0
          ? 'recovery-status: reconciled (exit 0)'
          : `recovery-status: incomplete, missing ${status.missing.join(', ')} (exit 17)`,
        status,
        status.exit,
      )
      return
    }

    const referenceUrl = process.env.COMPARE_DATABASE_URL
    if (!referenceUrl) {
      throw new Error('COMPARE_DATABASE_URL (the read-only pre-restore state) is required for --mode=compare.')
    }
    let reference: pg.Client
    try {
      reference = await connect(referenceUrl)
    } catch (error) {
      report('restore-comparison: cannot-connect (exit 2)', { error: String(error) }, 2)
      return
    }
    try {
      const comparison = await withReadOnlyTransaction(client, () =>
        withReadOnlyTransaction(reference, () => compareRestore(client, reference)),
      )
      report(
        comparison.exit === 0
          ? 'restore-comparison: identical (exit 0)'
          : comparison.exit === 14
            ? 'restore-comparison: evidence or published records missing or different (exit 14)'
            : 'restore-comparison: accounts or billing differ, input for the billing task (exit 15)',
        comparison,
        comparison.exit,
      )
    } finally {
      await reference.end()
    }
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
