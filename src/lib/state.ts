import "server-only";
import { query } from "./db";
import { AGENT_ROLES, type AgentEvent, type AppState, type Clearance, type Handoff, type SectorState } from "./types";

const SECTOR = `flights, surface, conflicts, sweeps, total_seen, airborne_count, emergency_seen, conflict_pairs,
  rwy_34l_occupied, rwy_34l_callsign, rwy_34l_agent, rwy_34l_since, rwy_07_occupied, rwy_07_callsign, rwy_07_agent, rwy_07_since,
  emergency_active, emergency_callsign, s1_verdict, s1_lead, s1_note, s1_skipped, s1_escalated, s2_runs, feed_error,
  last_swept_at, last_s1_at, last_s2_at, updated_at`;
const EVENT = "id, agent_role, action, callsign, runway, outcome, reason, note, latency_ms, flights_inspected, source, created_at";

export async function readSector(): Promise<SectorState> {
  return (await query<SectorState>(`SELECT ${SECTOR} FROM sector_state WHERE id = 'syd'`))[0]!;
}

export const readActiveHandoffs = () => query<Handoff>(
  `SELECT id, callsign, kind, phase, owner_agent, assigned_runway, target_alt_ft, priority, note, handoff_count, updated_at
   FROM flight_handoffs WHERE phase <> 'completed' ORDER BY priority DESC, updated_at DESC`);

export async function readState(): Promise<AppState> {
  const [sector, handoffs, clearances, totals, events, reports, clock] = await Promise.all([
    readSector(),
    readActiveHandoffs(),
    query<Clearance>("SELECT * FROM clearances ORDER BY id DESC LIMIT 30"),
    query<{ status: "approved" | "refused"; n: number }>("SELECT status, count(*) AS n FROM clearances GROUP BY status"),
    query<AgentEvent>(
      `SELECT e.* FROM unnest($1::text[]) AS r(role) CROSS JOIN LATERAL
         (SELECT ${EVENT} FROM agent_events WHERE agent_role = r.role AND action <> 'report' ORDER BY id DESC LIMIT 8) e ORDER BY e.id DESC`,
      [[...AGENT_ROLES, "S0"]]),
    query<AgentEvent>(
      `SELECT e.* FROM unnest($1::text[]) AS r(role) CROSS JOIN LATERAL
         (SELECT ${EVENT} FROM agent_events WHERE agent_role = r.role AND action = 'report' ORDER BY id DESC LIMIT 1) e`,
      [AGENT_ROLES]),
    query<{ now: string; running: boolean }>(
      `SELECT now() AS now, (s2_claimed_at > now() - interval '30 seconds' AND (s2_finished_at IS NULL OR s2_finished_at < s2_claimed_at)) IS TRUE AS running
       FROM sector_state WHERE id = 'syd'`),
  ]);
  const total = (s: string) => totals.find((t) => t.status === s)?.n ?? 0;
  const state: AppState = {
    server_now: clock[0]!.now,
    s2_running: clock[0]!.running,
    sector, handoffs, clearances,
    clearance_totals: { approved: total("approved"), refused: total("refused") },
    events,
    reports: Object.fromEntries(reports.map((r) => [r.agent_role, r])),
  };
  // Dates become the ISO strings the types promise, for the page as well as the API.
  return JSON.parse(JSON.stringify(state));
}
