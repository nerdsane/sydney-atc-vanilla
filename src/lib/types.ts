export const AGENT_ROLES = ["APP", "TWR", "DEP", "FLOW"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export type Runway = "34L" | "07";

export type Phase =
  | "approaching"
  | "handoff_to_tower"
  | "on_runway_34l"
  | "on_runway_07"
  | "handoff_to_departure"
  | "departing"
  | "completed";

/** What System 0 infers an aircraft is doing from its position and motion. */
export type FlightKind = "inbound" | "outbound" | "transit";

/** An airborne aircraft. x/y are nm east/north of YSSY, all at the sweep's instant. */
export interface Flight {
  hex: string;
  callsign: string;
  type: string | null;
  lat: number;
  lon: number;
  x: number;
  y: number;
  dist_nm: number;
  alt_ft: number;
  gs_kt: number;
  track_deg: number;
  vs_fpm: number;
  squawk: string | null;
  kind: FlightKind;
}

/** An aircraft on the ground at YSSY. */
export interface SurfaceFlight {
  hex: string;
  callsign: string;
  type: string | null;
  x: number;
  y: number;
  gs_kt: number;
  squawk: string | null;
  /** Runway strip the aircraft is physically on, from its ADS-B position. */
  on_strip: Runway | null;
  near_runway: Runway | null;
  /** Seen airborne earlier under this callsign, so it has arrived, not departing. */
  landed: boolean;
}

export interface ConflictPair {
  a: string;
  b: string;
  nm: number;
  dalt_ft: number;
}

export type S1Verdict = "quiet" | "watch" | "escalate" | "unavailable";

export interface SectorState {
  flights: Flight[];
  surface: SurfaceFlight[];
  conflicts: ConflictPair[];
  sweeps: number;
  total_seen: number;
  airborne_count: number;
  emergency_seen: number;
  conflict_pairs: number;
  rwy_34l_occupied: boolean;
  rwy_34l_callsign: string | null;
  rwy_34l_agent: string | null;
  rwy_34l_since: string | null;
  rwy_07_occupied: boolean;
  rwy_07_callsign: string | null;
  rwy_07_agent: string | null;
  rwy_07_since: string | null;
  emergency_active: boolean;
  emergency_callsign: string | null;
  s1_verdict: S1Verdict | null;
  s1_lead: number | null;
  s1_skipped: number;
  s1_escalated: number;
  s1_note: string | null;
  s2_runs: number;
  feed_error: string | null;
  last_swept_at: string | null;
  last_s1_at: string | null;
  last_s2_at: string | null;
  updated_at: string;
}

export interface Handoff {
  id: number;
  callsign: string;
  kind: "arrival" | "departure";
  phase: Phase;
  owner_agent: AgentRole;
  assigned_runway: Runway | "none";
  target_alt_ft: number | null;
  priority: number;
  note: string | null;
  handoff_count: number;
  updated_at: string;
}

export interface Clearance {
  id: number;
  callsign_1: string;
  callsign_2: string;
  agent_role: AgentRole;
  x1: number; y1: number; alt1: number; vx1: number; vy1: number; vs1: number;
  x2: number; y2: number; alt2: number; vx2: number; vy2: number; vs2: number;
  horizon_min: number;
  min_safe_alt_ft: number;
  status: "approved" | "refused";
  now_sq_nm: number;
  future_sq_nm: number;
  now_dalt_ft: number;
  future_dalt_ft: number;
  above_floor: boolean;
  verdict_reason: string;
  agent_note: string | null;
  source: "agent" | "api";
  created_at: string;
}

export type Outcome = "approved" | "refused" | "issued" | "monitoring" | "error";

export interface AgentEvent {
  id: number;
  /** S0 rows are the safety core's own housekeeping, never attributed to an agent. */
  agent_role: AgentRole | "S0";
  action: string;
  callsign: string | null;
  runway: string | null;
  outcome: Outcome;
  reason: string;
  note: string | null;
  latency_ms: number | null;
  flights_inspected: number | null;
  source: "agent" | "api" | "s0";
  created_at: string;
}

export interface AppState {
  server_now: string;
  /** The four agents are thinking right now. */
  s2_running: boolean;
  sector: SectorState;
  handoffs: Handoff[];
  clearances: Clearance[];
  clearance_totals: { approved: number; refused: number };
  /** Newest first: each role's latest actions. */
  events: AgentEvent[];
  /** Each role's latest cycle report. */
  reports: Partial<Record<AgentRole, AgentEvent>>;
}
