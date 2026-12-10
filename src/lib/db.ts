import "server-only";
import { attachDatabasePool } from "@vercel/functions";
import { Pool, types, type PoolClient } from "pg";

// Ids and counters fit comfortably in a JS number.
types.setTypeParser(types.builtins.INT8, Number);

const globalForDb = globalThis as unknown as { atcPool?: Pool; atcSchema?: Promise<void> };

function pool(): Pool {
  if (!globalForDb.atcPool) {
    const raw = process.env.DATABASE_URL ?? process.env.POSTGRES_URL;
    if (!raw) throw new Error("DATABASE_URL is not set");
    // pg treats "require" as full verification today and warns about it; say so explicitly.
    const url = new URL(raw);
    url.searchParams.set("sslmode", "verify-full");
    const created = new Pool({ connectionString: url.toString(), max: 8, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
    created.on("error", (e) => console.error("idle database client failed:", e.message));
    attachDatabasePool(created);
    globalForDb.atcPool = created;
  }
  return globalForDb.atcPool;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sector_state (
  id text PRIMARY KEY CHECK (id = 'syd'),
  flights jsonb NOT NULL DEFAULT '[]',
  surface jsonb NOT NULL DEFAULT '[]',
  conflicts jsonb NOT NULL DEFAULT '[]',
  sweeps bigint NOT NULL DEFAULT 0,
  total_seen integer NOT NULL DEFAULT 0,
  airborne_count integer NOT NULL DEFAULT 0,
  emergency_seen integer NOT NULL DEFAULT 0,
  conflict_pairs integer NOT NULL DEFAULT 0,
  rwy_34l_occupied boolean NOT NULL DEFAULT false,
  rwy_34l_callsign text,
  rwy_34l_agent text,
  rwy_34l_since timestamptz,
  rwy_07_occupied boolean NOT NULL DEFAULT false,
  rwy_07_callsign text,
  rwy_07_agent text,
  rwy_07_since timestamptz,
  emergency_active boolean NOT NULL DEFAULT false,
  emergency_callsign text,
  emergency_last_seen_at timestamptz,
  s1_verdict text CHECK (s1_verdict IN ('quiet','watch','escalate','unavailable')),
  s1_lead integer,
  s1_note text,
  s1_skipped bigint NOT NULL DEFAULT 0,
  s1_escalated bigint NOT NULL DEFAULT 0,
  s2_runs bigint NOT NULL DEFAULT 0,
  feed_error text,
  sweep_claimed_at timestamptz,
  s1_claimed_at timestamptz,
  s2_claimed_at timestamptz,
  s2_finished_at timestamptz,
  last_swept_at timestamptz,
  last_s1_at timestamptz,
  last_s2_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crossing_runways_hold_one CHECK (NOT (rwy_34l_occupied AND rwy_07_occupied)),
  CONSTRAINT rwy_34l_named CHECK (rwy_34l_occupied = (rwy_34l_callsign IS NOT NULL)),
  CONSTRAINT rwy_07_named CHECK (rwy_07_occupied = (rwy_07_callsign IS NOT NULL))
);
INSERT INTO sector_state (id) VALUES ('syd') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS flight_handoffs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  callsign text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('arrival','departure')),
  phase text NOT NULL CHECK (phase IN ('approaching','handoff_to_tower','on_runway_34l','on_runway_07','handoff_to_departure','departing','completed')),
  owner_agent text NOT NULL CHECK (owner_agent IN ('APP','TWR','DEP','FLOW')),
  assigned_runway text NOT NULL DEFAULT 'none' CHECK (assigned_runway IN ('34L','07','none')),
  target_alt_ft integer,
  priority integer NOT NULL DEFAULT 50 CHECK (priority BETWEEN 0 AND 200),
  note text,
  handoff_count integer NOT NULL DEFAULT 0,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_owner_per_active_flight ON flight_handoffs (callsign) WHERE phase <> 'completed';
CREATE UNIQUE INDEX IF NOT EXISTS one_flight_on_the_runways ON flight_handoffs ((true)) WHERE phase IN ('on_runway_34l','on_runway_07');

CREATE TABLE IF NOT EXISTS clearances (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  callsign_1 text NOT NULL,
  callsign_2 text NOT NULL,
  agent_role text NOT NULL CHECK (agent_role IN ('APP','TWR','DEP','FLOW')),
  x1 integer NOT NULL, y1 integer NOT NULL, alt1 integer NOT NULL, vx1 integer NOT NULL, vy1 integer NOT NULL, vs1 integer NOT NULL,
  x2 integer NOT NULL, y2 integer NOT NULL, alt2 integer NOT NULL, vx2 integer NOT NULL, vy2 integer NOT NULL, vs2 integer NOT NULL,
  horizon_min integer NOT NULL,
  min_safe_alt_ft integer NOT NULL,
  status text NOT NULL CHECK (status IN ('approved','refused')),
  now_sq_nm double precision NOT NULL,
  future_sq_nm double precision NOT NULL,
  now_dalt_ft double precision NOT NULL,
  future_dalt_ft double precision NOT NULL,
  above_floor boolean NOT NULL,
  verdict_reason text NOT NULL,
  agent_note text,
  priority integer NOT NULL,
  source text NOT NULL CHECK (source IN ('agent','api')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS clearances_by_status ON clearances (status);

CREATE TABLE IF NOT EXISTS agent_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agent_role text NOT NULL CHECK (agent_role IN ('APP','TWR','DEP','FLOW','S0')),
  action text NOT NULL,
  callsign text,
  runway text,
  outcome text NOT NULL CHECK (outcome IN ('approved','refused','issued','monitoring','error')),
  reason text NOT NULL,
  note text,
  latency_ms integer,
  flights_inspected integer,
  tokens_in integer,
  tokens_out integer,
  source text NOT NULL CHECK (source IN ('agent','api','s0')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_events_by_role ON agent_events (agent_role, id DESC);
`;

/** Creates the schema once per instance; the lock keeps concurrent cold starts from racing. */
function ensureSchema(): Promise<void> {
  globalForDb.atcSchema ??= (async () => {
    const client = await pool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(340707)");
      await client.query(SCHEMA);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      globalForDb.atcSchema = undefined;
      throw e;
    } finally {
      client.release();
    }
  })();
  return globalForDb.atcSchema;
}

export async function query<T>(text: string, values: unknown[] = []): Promise<T[]> {
  await ensureSchema();
  return (await pool().query(text, values)).rows as T[];
}

export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureSchema();
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
