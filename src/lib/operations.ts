import "server-only";
/**
 * Every state change goes through here, whether an agent or the REST API asks.
 *
 * Each operation locks the one sector row first, so the four agents, running
 * at the same time, are judged one after another against current state. The
 * change and its audit row commit together.
 */
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { emitDenEvent } from "./den";
import {
  advance, check4DSeparation, checkEmergencyPreemption, checkHandoff, checkLanding, checkOwnership,
  checkRunwayExclusive, checkTakeoff, checkVacated, EMERGENCY_PRIORITY, HORIZON_MIN, isEmergencySquawk, MSA_FT,
  tightestTraffic, toKinematics, type HandoffAction, type SeparationResult, type Sweep,
} from "./system0";
import type { AgentRole, Flight, Handoff, Outcome, Runway, SectorState, SurfaceFlight } from "./types";

export interface Meta {
  source: "agent" | "api";
  latency_ms?: number;
  flights_inspected?: number;
  note?: string | null;
}

export interface OperationResult {
  outcome: "approved" | "refused";
  reason: string;
  clearance_id?: number;
}

type HandoffRow = Handoff & { last_seen_at: Date };
type LockedSector = Omit<SectorState, "last_swept_at" | "rwy_34l_since" | "rwy_07_since"> & {
  last_swept_at: Date | null; rwy_34l_since: Date | null; rwy_07_since: Date | null; emergency_last_seen_at: Date | null; now: Date;
};

/** Clearances judged on positions older than this would be judged on fiction. */
const STALE_SECONDS = 90;
/** Three agent cycles: after that S0 releases a runway the aircraft has demonstrably left. */
const RUNWAY_WATCHDOG_SECONDS = 180;

const columns = (rwy: Runway) => (rwy === "34L" ? "rwy_34l" : "rwy_07");
const runwayPhase = (rwy: Runway) => (rwy === "34L" ? "on_runway_34l" : "on_runway_07");

async function lockSector(c: PoolClient): Promise<LockedSector> {
  return (await c.query("SELECT *, clock_timestamp() AS now FROM sector_state WHERE id = 'syd' FOR UPDATE")).rows[0];
}

/** The sector as it is now: locked, with every aircraft moved on since the last sweep. */
async function open(c: PoolClient, callsign: string) {
  const sector = await lockSector(c);
  const age = sector.last_swept_at ? (sector.now.getTime() - sector.last_swept_at.getTime()) / 1000 : Infinity;
  const flights = Number.isFinite(age) ? sector.flights.map((f) => advance(f, Math.max(0, age))) : [];
  const row: HandoffRow | null = (await c.query(
    "SELECT * FROM flight_handoffs WHERE callsign = $1 AND phase <> 'completed'", [callsign])).rows[0] ?? null;
  const flight = flights.find((f) => f.callsign === callsign) ?? null;
  const surface = sector.surface.find((s) => s.callsign === callsign) ?? null;
  // Only a live emergency squawk confers emergency priority; nobody can claim it.
  const priority = isEmergencySquawk(flight?.squawk ?? surface?.squawk) ? Math.max(EMERGENCY_PRIORITY, row?.priority ?? 0)
    : Math.min(row?.priority ?? 50, EMERGENCY_PRIORITY - 1);
  const stale = age > STALE_SECONDS ? `traffic picture is ${Number.isFinite(age) ? `${Math.round(age)} s old` : "empty"}; no clearances until the next sweep` : null;
  return { sector, flights, row, flight, surface, priority, stale };
}

interface EventInput {
  role: AgentRole | "S0"; action: string; callsign?: string | null; runway?: string | null;
  outcome: Outcome; reason: string; source: "agent" | "api" | "s0";
  note?: string | null; latency_ms?: number | null; flights_inspected?: number | null; tokens_in?: number | null; tokens_out?: number | null;
}

async function insertEvent(c: PoolClient, e: EventInput) {
  await c.query(
    `INSERT INTO agent_events (agent_role, action, callsign, runway, outcome, reason, note, latency_ms, flights_inspected, tokens_in, tokens_out, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [e.role, e.action, e.callsign ?? null, e.runway ?? null, e.outcome, e.reason, e.note ?? null,
      e.latency_ms ?? null, e.flights_inspected ?? null, e.tokens_in ?? null, e.tokens_out ?? null, e.source]);
}

export const logEvent = async (e: EventInput) => {
  await transaction((c) => insertEvent(c, e));
  await emitDenEvent({
    by: `s2.${e.role.toLowerCase()}`,
    kind: "agent_event",
    agent_role: e.role,
    action: e.action,
    callsign: e.callsign ?? null,
    runway: e.runway ?? null,
    outcome: e.outcome,
    reason: e.reason,
    latency_ms: e.latency_ms ?? null,
    source: e.source,
  });
};

/** Runs one ruling under the sector lock and writes its audit row in the same commit. */
async function rule(
  role: AgentRole, action: string, callsign: string, runway: Runway | null, meta: Meta,
  decide: (c: PoolClient, s: Awaited<ReturnType<typeof open>>) => Promise<{ ok: boolean; reason: string; clearance_id?: number }>,
): Promise<OperationResult> {
  const res = await transaction(async (c) => {
    const { ok, reason, clearance_id } = await decide(c, await open(c, callsign));
    const outcome = ok ? "approved" : "refused";
    await insertEvent(c, { role, action, callsign, runway, outcome, reason, ...meta });
    return { outcome, reason, ...(clearance_id ? { clearance_id } : {}) } as OperationResult;
  });
  await emitDenEvent({
    by: `s0.${role.toLowerCase()}`,
    kind: action === "propose_clearance" ? "clearance" : "agent_event",
    agent_role: role,
    action,
    callsign,
    runway,
    outcome: res.outcome,
    reason: res.reason,
    clearance_id: res.clearance_id ?? null,
    latency_ms: meta.latency_ms ?? null,
    source: meta.source,
  });
  return res;
}

const releaseRunway = (c: PoolClient, rwy: Runway) => c.query(
  `UPDATE sector_state SET ${columns(rwy)}_occupied = false, ${columns(rwy)}_callsign = NULL, ${columns(rwy)}_agent = NULL,
     ${columns(rwy)}_since = NULL, updated_at = now() WHERE id = 'syd'`);

// ---------------------------------------------------------------- runways

export function clearRunway(
  input: { role: AgentRole; callsign: string; runway: Runway; operation: "landing" | "takeoff" }, meta: Meta,
) {
  const { role, callsign, runway, operation } = input;
  return rule(role, `clear_${operation}`, callsign, runway, meta, async (c, s) => {
    if (role !== "TWR") return { ok: false, reason: `only Tower clears aircraft onto the runways, not ${role}` };
    if (s.stale) return { ok: false, reason: s.stale };
    const preempted = checkEmergencyPreemption(s.sector, s.priority);
    if (!preempted.ok) return preempted;
    const exclusive = checkRunwayExclusive(s.sector, runway);
    if (!exclusive.ok) return exclusive;
    const eligible = operation === "landing" ? checkLanding(s.row, callsign, s.flight) : checkTakeoff(s.row, callsign, s.surface, runway);
    if (!eligible.ok) return eligible;

    await c.query(
      `UPDATE sector_state SET ${columns(runway)}_occupied = true, ${columns(runway)}_callsign = $1, ${columns(runway)}_agent = $2,
         ${columns(runway)}_since = now(), updated_at = now() WHERE id = 'syd'`, [callsign, role]);
    if (s.row) {
      await c.query(
        `UPDATE flight_handoffs SET phase = $2, owner_agent = 'TWR', assigned_runway = $3,
           handoff_count = handoff_count + (owner_agent <> 'TWR')::int, updated_at = now() WHERE id = $1`,
        [s.row.id, runwayPhase(runway), runway]);
    } else {
      await c.query(
        `INSERT INTO flight_handoffs (callsign, kind, phase, owner_agent, assigned_runway, priority, note) VALUES ($1,'departure',$2,'TWR',$3,$4,$5)`,
        [callsign, runwayPhase(runway), runway, s.priority, meta.note ?? null]);
    }
    return { ok: true, reason: `${eligible.reason}; ${exclusive.reason}` };
  });
}

export function vacateRunway(input: { role: AgentRole; callsign: string; runway: Runway }, meta: Meta) {
  const { role, callsign, runway } = input;
  return rule(role, "vacate_runway", callsign, runway, meta, async (c, s) => {
    if (role !== "TWR") return { ok: false, reason: `only Tower releases the runways, not ${role}` };
    const holder = s.sector[`${columns(runway)}_callsign` as "rwy_34l_callsign" | "rwy_07_callsign"];
    if (holder !== callsign || !s.row) return { ok: false, reason: holder ? `the runway is held by ${holder}, not ${callsign}` : `the runway is already free` };
    if (s.stale) return { ok: false, reason: s.stale };
    const unseen = (s.sector.now.getTime() - s.row.last_seen_at.getTime()) / 1000;
    const vacated = checkVacated(s.row.kind, callsign, runway, s.flight, s.surface, unseen);
    if (!vacated.ok) return vacated;
    await releaseRunway(c, runway);
    await c.query("UPDATE flight_handoffs SET phase = $2, updated_at = now() WHERE id = $1", [s.row.id, vacated.next]);
    return vacated;
  });
}

// ---------------------------------------------------------------- ownership

export function moveHandoff(
  input: { role: AgentRole; action: HandoffAction; callsign: string; runway?: Runway | null; target_alt_ft?: number | null }, meta: Meta,
) {
  const { role, action, callsign, runway, target_alt_ft } = input;
  return rule(role, action, callsign, runway ?? null, meta, async (c, s) => {
    if (s.stale) return { ok: false, reason: s.stale };
    const ruling = checkHandoff(role, action, callsign, s.row, s.flight);
    if (!ruling.ok) return ruling;
    const { phase, owner, kind } = ruling.target;
    const assigned = runway ?? s.row?.assigned_runway ?? "none";
    if (action === "handoff_to_tower" && assigned === "none") return { ok: false, reason: `${callsign} needs an arrival runway before it goes to Tower` };
    if (s.row) {
      await c.query(
        `UPDATE flight_handoffs SET phase = $2, handoff_count = handoff_count + (owner_agent <> $3)::int, owner_agent = $3, kind = $4,
           assigned_runway = $5, target_alt_ft = COALESCE($6, target_alt_ft), priority = $7, note = COALESCE($8, note), updated_at = now() WHERE id = $1`,
        [s.row.id, phase, owner, kind, assigned, target_alt_ft ?? null, s.priority, meta.note ?? null]);
    } else {
      await c.query(
        `INSERT INTO flight_handoffs (callsign, kind, phase, owner_agent, assigned_runway, target_alt_ft, priority, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [callsign, kind, phase, owner, assigned, target_alt_ft ?? null, s.priority, meta.note ?? null]);
    }
    return ruling;
  });
}

export function setPriority(input: { role: AgentRole; callsign: string; priority: number }, meta: Meta) {
  const { role, callsign, priority } = input;
  return rule(role, "set_priority", callsign, null, meta, async (c, s) => {
    if (role !== "FLOW") return { ok: false, reason: `only Flow sets priority, not ${role}` };
    if (!s.row) return { ok: false, reason: `${callsign} is not a managed flight` };
    if (priority >= EMERGENCY_PRIORITY && !isEmergencySquawk(s.flight?.squawk ?? s.surface?.squawk)) {
      return { ok: false, reason: `priority ${EMERGENCY_PRIORITY} and above needs an emergency squawk; ${callsign} has none` };
    }
    if (s.row.priority === priority) return { ok: false, reason: `${callsign} already has priority ${priority}` };
    await c.query("UPDATE flight_handoffs SET priority = $2, updated_at = now() WHERE id = $1", [s.row.id, priority]);
    return { ok: true, reason: `${callsign} priority ${s.row.priority} to ${priority}` };
  });
}

// ---------------------------------------------------------------- emergencies

export function changeEmergency(input: { role: AgentRole; callsign: string; declare: boolean }, meta: Meta) {
  const { role, callsign, declare } = input;
  return rule(role, declare ? "declare_emergency" : "resolve_emergency", callsign, null, meta, async (c, s) => {
    if (role !== "FLOW") return { ok: false, reason: `only Flow manages emergencies, not ${role}` };
    const squawk = s.flight?.squawk ?? s.surface?.squawk;
    if (declare) {
      if (!isEmergencySquawk(squawk)) return { ok: false, reason: `${callsign} is not squawking 7700, 7600 or 7500` };
      if (s.sector.emergency_active) return { ok: false, reason: `emergency ${s.sector.emergency_callsign} is already active` };
      await c.query("UPDATE sector_state SET emergency_active = true, emergency_callsign = $1, emergency_last_seen_at = now(), updated_at = now() WHERE id = 'syd'", [callsign]);
      return { ok: true, reason: `${callsign} squawking ${squawk}; clearances below priority ${EMERGENCY_PRIORITY} stop` };
    }
    if (!s.sector.emergency_active || s.sector.emergency_callsign !== callsign) return { ok: false, reason: `no active emergency for ${callsign}` };
    if (isEmergencySquawk(squawk)) return { ok: false, reason: `${callsign} is still squawking ${squawk}` };
    await endEmergency(c);
    return { ok: true, reason: `${callsign} no longer squawks an emergency` };
  });
}

const endEmergency = (c: PoolClient) => c.query(
  "UPDATE sector_state SET emergency_active = false, emergency_callsign = NULL, emergency_last_seen_at = NULL, updated_at = now() WHERE id = 'syd'");

// ---------------------------------------------------------------- 4D clearances

export interface ClearanceInput {
  role: AgentRole; callsign: string; traffic?: string | null;
  target_alt_ft?: number | null; heading_deg?: number | null; speed_kt?: number | null;
}

/**
 * Judges a vector against the named traffic and then against every other live
 * aircraft, so an approval means clear of all traffic. The row records the
 * pair that decided it.
 */
export function proposeClearance(input: ClearanceInput, meta: Meta) {
  const { role, callsign, traffic } = input;
  return rule(role, "propose_clearance", callsign, null, meta, async (c, s) => {
    if (!s.flight) return { ok: false, reason: `${callsign} is not airborne in the live feed` };
    const me = toKinematics(s.flight, input);
    const tightest = tightestTraffic(me, callsign, s.flights);
    if (!tightest) return { ok: false, reason: "no other live traffic to separate from" };
    const namedFlight = traffic && traffic !== callsign ? s.flights.find((f) => f.callsign === traffic) : undefined;
    if (traffic && !namedFlight) return { ok: false, reason: `traffic ${traffic} is not airborne in the live feed` };

    const separated = (r: SeparationResult) => r.now_separated && r.future_separated;
    const named = namedFlight && { flight: namedFlight, result: check4DSeparation(me, toKinematics(namedFlight)) };
    const worst = named && (!separated(named.result) || separated(tightest.result)) ? named : tightest;
    const other = toKinematics(worst.flight);

    const rulings = [
      s.stale ? { ok: false, reason: s.stale } : null,
      checkEmergencyPreemption(s.sector, s.priority),
      checkOwnership(s.row, role, callsign),
      { ok: worst.result.clearance_safe, reason: worst.result.verdict_reason },
    ];
    const verdict = rulings.find((r) => r && !r.ok) ?? rulings[3]!;
    const vector = [
      input.target_alt_ft != null ? `${input.target_alt_ft.toLocaleString("en-AU")} ft` : null,
      input.heading_deg != null ? `track ${String(Math.round(input.heading_deg)).padStart(3, "0")}` : null,
      input.speed_kt != null ? `${input.speed_kt} kt` : null,
    ].filter(Boolean).join(", ") || "present track and rate";
    const reason = `${vector}: ${verdict.reason} (${worst.flight.callsign})`;

    const { id } = (await c.query(
      `INSERT INTO clearances (callsign_1, callsign_2, agent_role, x1,y1,alt1,vx1,vy1,vs1, x2,y2,alt2,vx2,vy2,vs2, horizon_min, min_safe_alt_ft,
         status, now_sq_nm, future_sq_nm, now_dalt_ft, future_dalt_ft, above_floor, verdict_reason, agent_note, priority, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING id`,
      [callsign, worst.flight.callsign, role, me.x, me.y, me.alt, me.vx, me.vy, me.vs, other.x, other.y, other.alt, other.vx, other.vy, other.vs,
        HORIZON_MIN, MSA_FT, verdict.ok ? "approved" : "refused", worst.result.now_sq_nm, worst.result.future_sq_nm,
        worst.result.now_dalt_ft, worst.result.future_dalt_ft, worst.result.above_floor, reason, meta.note ?? null, s.priority, meta.source])).rows[0];
    if (verdict.ok && input.target_alt_ft != null && s.row) {
      await c.query("UPDATE flight_handoffs SET target_alt_ft = $2, updated_at = now() WHERE id = $1", [s.row.id, input.target_alt_ft]);
    }
    return { ok: verdict.ok, reason, clearance_id: id as number };
  });
}

// ---------------------------------------------------------------- sweeps

/**
 * Stores a sweep and squares managed flights with what the aircraft actually
 * did. These are System 0's own acts and are logged as S0, not as an agent.
 */
export async function commitSweep(parse: (prev: { flights: Flight[]; surface: SurfaceFlight[] }) => Sweep) {
  return transaction(async (c) => {
    const sector = await lockSector(c);
    const sweep = parse(sector);
    await c.query(
      `UPDATE sector_state SET flights = $1, surface = $2, conflicts = $3, sweeps = sweeps + 1, total_seen = $4, airborne_count = $5,
         emergency_seen = $6, conflict_pairs = $7, feed_error = NULL, last_swept_at = clock_timestamp(), updated_at = now() WHERE id = 'syd'`,
      [JSON.stringify(sweep.flights), JSON.stringify(sweep.surface), JSON.stringify(sweep.conflicts),
        sweep.total_seen, sweep.airborne_count, sweep.emergencies.length, sweep.conflicts.length]);
    await c.query("UPDATE flight_handoffs SET last_seen_at = now() WHERE phase <> 'completed' AND callsign = ANY($1)", [sweep.callsigns]);

    const s0 = (action: string, callsign: string, reason: string, runway: Runway | null = null) =>
      insertEvent(c, { role: "S0", action, callsign, runway, outcome: "issued", reason, source: "s0" });

    const mayday = sweep.emergencies.find((e) => e.squawk === "7700");
    if (!sector.emergency_active && mayday) {
      await c.query("UPDATE sector_state SET emergency_active = true, emergency_callsign = $1, emergency_last_seen_at = now() WHERE id = 'syd'", [mayday.callsign]);
      await s0("declare_emergency", mayday.callsign, `${mayday.callsign} squawking 7700; clearances below priority ${EMERGENCY_PRIORITY} stop`);
    } else if (sector.emergency_active) {
      if (sweep.emergencies.some((e) => e.callsign === sector.emergency_callsign)) {
        await c.query("UPDATE sector_state SET emergency_last_seen_at = now() WHERE id = 'syd'");
      } else if (sector.emergency_last_seen_at && sector.now.getTime() - sector.emergency_last_seen_at.getTime() > 300_000) {
        // FLOW normally resolves this; five quiet minutes means it could not.
        await endEmergency(c);
        await s0("resolve_emergency", sector.emergency_callsign ?? "", "no emergency squawk for five minutes");
      }
    }

    const rows: HandoffRow[] = (await c.query("SELECT * FROM flight_handoffs WHERE phase <> 'completed'")).rows;
    for (const row of rows) {
      const flight = sweep.flights.find((f) => f.callsign === row.callsign) ?? null;
      const surface = sweep.surface.find((f) => f.callsign === row.callsign) ?? null;
      const unseen = (sector.now.getTime() - row.last_seen_at.getTime()) / 1000;
      const finish = async (reason: string, phase = "completed") => {
        await c.query("UPDATE flight_handoffs SET phase = $2, updated_at = now() WHERE id = $1", [row.id, phase]);
        await s0(phase === "completed" ? "close_flight" : "release_runway", row.callsign, reason, row.assigned_runway === "none" ? null : row.assigned_runway);
      };
      if (row.phase === "on_runway_34l" || row.phase === "on_runway_07") {
        const rwy: Runway = row.phase === "on_runway_34l" ? "34L" : "07";
        const since = rwy === "34L" ? sector.rwy_34l_since : sector.rwy_07_since;
        const held = since ? (sector.now.getTime() - since.getTime()) / 1000 : Infinity;
        const vacated = checkVacated(row.kind, row.callsign, rwy, flight, surface, sweep.callsigns.includes(row.callsign) ? 0 : unseen);
        if (held >= RUNWAY_WATCHDOG_SECONDS && vacated.ok) {
          await releaseRunway(c, rwy);
          await finish(`${vacated.reason}; Tower had not released it`, vacated.next);
        }
      } else if (surface && row.kind === "arrival") {
        await finish(`${row.callsign} landed before Tower cleared it here`);
      } else if (flight && flight.dist_nm > 60) {
        await finish(`${row.callsign} is ${Math.round(flight.dist_nm)} nm out, beyond Sydney's airspace`);
      } else if (!sweep.callsigns.includes(row.callsign) && unseen > 120) {
        await finish(`${row.callsign} has not transmitted for ${Math.round(unseen)} s`);
      }
    }
    return sweep;
  });
}
