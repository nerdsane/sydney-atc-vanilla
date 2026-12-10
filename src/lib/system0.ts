/**
 * System 0: the deterministic safety core.
 *
 * Everything here is pure, so the same code decides on the server and draws
 * the evidence in the browser. Database locking lives in operations.ts.
 */
import type {
  AgentRole, ConflictPair, Flight, FlightKind, Handoff, Phase, Runway, SurfaceFlight,
} from "./types";

export const YSSY = { lat: -33.9461, lon: 151.1772 } as const;
const COS_LAT = 0.8295;
export const ADSB_URL = "https://opendata.adsb.fi/api/v2/lat/-33.946/lon/151.177/dist/100";
export const MAX_FLIGHTS = 48;
export const EMERGENCY_SQUAWKS = ["7700", "7600", "7500"] as const;

export const SEPARATION_NM = 5;
export const SEPARATION_FT = 1000;
export const MSA_FT = 3000;
export const HORIZON_MIN = 5;
export const STEP_SECONDS = 15;
export const EMERGENCY_PRIORITY = 100;

/** A landing clearance locks both runways, so it is only given on final. */
export const LANDING_RANGE_NM = 10;
export const LANDING_MAX_ALT_FT = 5000;
/** Beyond this an aircraft has left the Sydney terminal area. */
export const TERMINAL_EXIT_NM = 30;
export const TERMINAL_EXIT_FT = 10000;
export const leftTerminal = (f: Flight) => f.dist_nm >= TERMINAL_EXIT_NM || f.alt_ft >= TERMINAL_EXIT_FT;

const round = (n: number, places = 0) => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

export function project(lat: number, lon: number) {
  return { x: (lon - YSSY.lon) * 60 * COS_LAT, y: (lat - YSSY.lat) * 60 };
}

// ---------------------------------------------------------------- runways

interface RunwayGeometry { name: Runway; label: string; a: { x: number; y: number }; b: { x: number; y: number } }

/**
 * Surveyed thresholds (OurAirports). Runway names and the published
 * 335/155 and 065/245 bearings are magnetic; the radar is true north, where
 * the strips lie on about 348 and 074 degrees.
 */
export const RUNWAYS: Record<Runway, RunwayGeometry> = {
  "34L": { name: "34L", label: "34L", a: project(-33.964267, 151.180646), b: project(-33.929343, 151.17159) },
  "07": { name: "07", label: "07/25", a: project(-33.943747, 151.163596), b: project(-33.9375, 151.190002) },
};

export function distanceToRunway(x: number, y: number, rwy: Runway): number {
  const { a, b } = RUNWAYS[rwy];
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - a.x - t * dx, y - a.y - t * dy);
}

function nearestRunway(x: number, y: number, within: number): Runway | null {
  const d34 = distanceToRunway(x, y, "34L"), d07 = distanceToRunway(x, y, "07");
  const [rwy, d]: [Runway, number] = d34 <= d07 ? ["34L", d34] : ["07", d07];
  return d <= within ? rwy : null;
}

// ---------------------------------------------------------------- telemetry

interface RawAircraft {
  hex?: string; flight?: string; r?: string; t?: string; type?: string; category?: string;
  lat?: number; lon?: number; alt_baro?: number | "ground"; alt_geom?: number;
  gs?: number; track?: number; baro_rate?: number; geom_rate?: number;
  squawk?: string; seen_pos?: number;
}

export interface Sweep {
  flights: Flight[];
  surface: SurfaceFlight[];
  conflicts: ConflictPair[];
  /** Every callsign in the feed, including those beyond the nearest 48. */
  callsigns: string[];
  total_seen: number;
  airborne_count: number;
  emergencies: { callsign: string; squawk: string }[];
}

const isEmergency = (squawk: string | null | undefined): squawk is string =>
  !!squawk && (EMERGENCY_SQUAWKS as readonly string[]).includes(squawk);
export { isEmergency as isEmergencySquawk };

export function velocity(gs: number, track: number) {
  const r = (track * Math.PI) / 180;
  return { vx: gs * Math.sin(r), vy: gs * Math.cos(r) };
}

/** Dead-reckons an aircraft forward along its reported track, speed and vertical rate. */
export function advance(f: Flight, seconds: number): Flight {
  const { vx, vy } = velocity(f.gs_kt, f.track_deg);
  const x = f.x + (vx * seconds) / 3600, y = f.y + (vy * seconds) / 3600;
  return { ...f, x, y, dist_nm: round(Math.hypot(x, y), 2), alt_ft: Math.max(0, Math.round(f.alt_ft + (f.vs_fpm * seconds) / 60)) };
}

/** Transport-speed aircraft sorted by vertical trend; light VFR traffic is transit. */
function classify(f: Omit<Flight, "kind">): FlightKind {
  if (f.gs_kt < 130 || f.dist_nm > 60 || f.alt_ft > 28000) return "transit";
  if (f.vs_fpm >= 300) return "outbound";
  const { vx, vy } = velocity(f.gs_kt, f.track_deg);
  const closing = -(f.x * vx + f.y * vy) / Math.max(f.dist_nm * f.gs_kt, 1);
  if (f.vs_fpm <= -250) return closing > -0.3 || f.dist_nm < 25 ? "inbound" : "transit";
  return f.alt_ft <= 12000 && closing > 0.3 ? "inbound" : "transit";
}

export function parseSweep(payload: unknown, previous: { flights: Flight[]; surface: SurfaceFlight[] }): Sweep {
  const raw = (payload as { aircraft?: RawAircraft[] } | null)?.aircraft;
  if (!Array.isArray(raw)) throw new Error("ADS-B feed returned no aircraft array");

  const wasAirborne = new Set(previous.flights.filter((f) => f.kind !== "outbound").map((f) => f.callsign));
  const hadLanded = new Set(previous.surface.filter((s) => s.landed).map((s) => s.callsign));
  const airborne: Flight[] = [];
  const surface: SurfaceFlight[] = [];
  const callsigns: string[] = [];

  for (const a of raw) {
    // Category C is ground vehicles and obstacles; GND and TWR are fixed or vehicle transmitters.
    if (!a.hex || a.lat == null || a.lon == null) continue;
    if (a.category?.startsWith("C") || a.t === "GND" || a.t === "TWR") continue;
    const age = a.seen_pos ?? 0;
    const callsign = (a.flight?.trim() || a.r?.trim() || a.hex).toUpperCase().replace(/\s+/g, "");
    const base = { hex: a.hex, callsign, type: a.t ?? null, squawk: a.squawk ?? null };
    const p = project(a.lat, a.lon);

    if (a.alt_baro === "ground") {
      callsigns.push(callsign);
      if (Math.hypot(p.x, p.y) > 2.5) continue;
      surface.push({
        ...base, x: round(p.x, 3), y: round(p.y, 3), gs_kt: round(a.gs ?? 0),
        on_strip: nearestRunway(p.x, p.y, 0.025),
        near_runway: nearestRunway(p.x, p.y, 0.15),
        landed: wasAirborne.has(callsign) || hadLanded.has(callsign),
      });
      continue;
    }

    const alt = a.alt_baro ?? a.alt_geom;
    if (typeof alt !== "number" || a.gs == null || a.track == null || age > 30) continue;
    callsigns.push(callsign);
    // Bring every report forward to the same instant before comparing aircraft.
    const { vx, vy } = velocity(a.gs, a.track);
    const x = p.x + (vx * age) / 3600, y = p.y + (vy * age) / 3600;
    const vs = a.baro_rate ?? a.geom_rate ?? 0;
    const flight = {
      ...base,
      lat: round(YSSY.lat + y / 60, 5), lon: round(YSSY.lon + x / (60 * COS_LAT), 5),
      x: round(x, 3), y: round(y, 3), dist_nm: round(Math.hypot(x, y), 2),
      alt_ft: round(alt), gs_kt: round(a.gs, 1), track_deg: round(a.track, 1), vs_fpm: round(vs),
    };
    airborne.push({ ...flight, kind: classify(flight) });
  }

  airborne.sort((m, n) => m.x ** 2 + m.y ** 2 - (n.x ** 2 + n.y ** 2));
  const flights = airborne.slice(0, MAX_FLIGHTS);
  return {
    flights, surface, callsigns,
    conflicts: findConflicts(flights),
    total_seen: callsigns.length,
    airborne_count: airborne.length,
    // Emergencies are looked for in the whole feed, not only the nearest 48.
    emergencies: [...airborne, ...surface].filter((f) => isEmergency(f.squawk))
      .map((f) => ({ callsign: f.callsign, squawk: f.squawk! })),
  };
}

export function findConflicts(flights: Flight[]): ConflictPair[] {
  const pairs: ConflictPair[] = [];
  for (let i = 0; i < flights.length; i++) {
    for (let j = i + 1; j < flights.length; j++) {
      const a = flights[i]!, b = flights[j]!;
      const sq = (a.x - b.x) ** 2 + (a.y - b.y) ** 2, dalt = Math.abs(a.alt_ft - b.alt_ft);
      if (sq < SEPARATION_NM ** 2 && dalt < SEPARATION_FT) {
        pairs.push({ a: a.callsign, b: b.callsign, nm: round(Math.sqrt(sq), 2), dalt_ft: dalt });
      }
    }
  }
  return pairs.sort((p, q) => p.nm - q.nm);
}

// ---------------------------------------------------------------- 4D separation

/** Integers: tenths of nm, feet, tenths of knots, feet per minute. */
export interface Kinematics { x: number; y: number; alt: number; vx: number; vy: number; vs: number }

export interface SeparationStep { t: number; sq_nm: number; dalt_ft: number; alt1: number; alt2: number; separated: boolean }

export interface SeparationResult {
  clearance_safe: boolean;
  now_separated: boolean;
  future_separated: boolean;
  above_floor: boolean;
  now_sq_nm: number;
  future_sq_nm: number;
  now_dalt_ft: number;
  future_dalt_ft: number;
  /** The step with the least margin against 5 nm or 1,000 ft. */
  tightest: SeparationStep;
  margin: number;
  steps: SeparationStep[];
  verdict_reason: string;
}

export function toKinematics(f: Flight, change: { target_alt_ft?: number | null; heading_deg?: number | null; speed_kt?: number | null } = {}): Kinematics {
  const { vx, vy } = velocity(change.speed_kt ?? f.gs_kt, change.heading_deg ?? f.track_deg);
  return {
    x: Math.round(f.x * 10), y: Math.round(f.y * 10), alt: f.alt_ft,
    vx: Math.round(vx * 10), vy: Math.round(vy * 10),
    // An assigned level is flown at the constant rate that reaches it at the horizon.
    vs: change.target_alt_ft == null ? f.vs_fpm : Math.trunc((change.target_alt_ft - f.alt_ft) / HORIZON_MIN),
  };
}

/**
 * Checks all 21 steps, 0 to 300 s: at least 5.0 nm apart OR at least 1,000 ft
 * apart, with aircraft 1 never below the safe altitude. Comparisons are on
 * integers scaled by 3600 (horizontal) and 60 (vertical), so none round.
 */
export function check4DSeparation(a: Kinematics, b: Kinematics, horizonMin = HORIZON_MIN, floorFt = MSA_FT): SeparationResult {
  const steps: SeparationStep[] = [];
  let aboveFloor = true, belowAt = 0;
  for (let t = 0; t <= horizonMin * 60; t += STEP_SECONDS) {
    const dx = (a.x - b.x) * 3600 + (a.vx - b.vx) * t;
    const dy = (a.y - b.y) * 3600 + (a.vy - b.vy) * t;
    const sq = dx * dx + dy * dy;
    const alt1 = a.alt * 60 + a.vs * t, alt2 = b.alt * 60 + b.vs * t;
    const dalt = Math.abs(alt1 - alt2);
    const separated = sq >= (SEPARATION_NM * 10 * 3600) ** 2 || dalt >= SEPARATION_FT * 60;
    if (aboveFloor && alt1 < floorFt * 60) { aboveFloor = false; belowAt = t; }
    steps.push({ t, sq_nm: sq / 36000 ** 2, dalt_ft: dalt / 60, alt1: alt1 / 60, alt2: alt2 / 60, separated });
  }
  const marginOf = (s: SeparationStep) => Math.max(Math.sqrt(s.sq_nm) / SEPARATION_NM, s.dalt_ft / SEPARATION_FT);
  const now = steps[0]!, end = steps[steps.length - 1]!;
  const tightest = steps.reduce((m, s) => (marginOf(s) < marginOf(m) ? s : m));
  const lost = steps.find((s) => !s.separated);
  const describe = (s: SeparationStep) => `${Math.sqrt(s.sq_nm).toFixed(1)} nm and ${Math.round(s.dalt_ft).toLocaleString("en-AU")} ft apart`;

  const faults: string[] = [];
  if (lost) faults.push(`separation lost at +${lost.t} s: ${describe(lost)}`);
  if (!aboveFloor) faults.push(`below the ${floorFt.toLocaleString("en-AU")} ft safe altitude at +${belowAt} s`);
  return {
    clearance_safe: faults.length === 0,
    now_separated: now.separated,
    future_separated: steps.slice(1).every((s) => s.separated),
    above_floor: aboveFloor,
    now_sq_nm: now.sq_nm, future_sq_nm: end.sq_nm, now_dalt_ft: now.dalt_ft, future_dalt_ft: end.dalt_ft,
    tightest, margin: marginOf(tightest), steps,
    verdict_reason: faults.length
      ? faults.join("; ")
      : `clear at all ${steps.length} steps; tightest at +${tightest.t} s: ${describe(tightest)}`,
  };
}

/** The live aircraft that leaves the least margin to `me`. */
export function tightestTraffic(me: Kinematics, callsign: string, flights: Flight[]) {
  let best: { flight: Flight; result: SeparationResult } | null = null;
  for (const flight of flights) {
    if (flight.callsign === callsign) continue;
    const result = check4DSeparation(me, toKinematics(flight));
    if (!best || result.margin < best.result.margin) best = { flight, result };
  }
  return best;
}

// ---------------------------------------------------------------- rules

export type Ruling<T = object> = ({ ok: true; reason: string } & T) | { ok: false; reason: string };
const refuse = (reason: string) => ({ ok: false as const, reason });

export interface RunwayLock {
  rwy_34l_occupied: boolean; rwy_34l_callsign: string | null;
  rwy_07_occupied: boolean; rwy_07_callsign: string | null;
}

/** 34L and 07/25 cross on the tarmac: together they hold at most one aircraft. */
export function checkRunwayExclusive(lock: RunwayLock, rwy: Runway): Ruling {
  const holder = lock.rwy_34l_occupied ? { rwy: "34L" as Runway, cs: lock.rwy_34l_callsign }
    : lock.rwy_07_occupied ? { rwy: "07" as Runway, cs: lock.rwy_07_callsign } : null;
  if (!holder) return { ok: true, reason: `${RUNWAYS[rwy].label} and the crossing runway are both free` };
  return refuse(holder.rwy === rwy
    ? `${RUNWAYS[rwy].label} is already occupied by ${holder.cs}`
    : `crossing runway ${RUNWAYS[holder.rwy].label} is occupied by ${holder.cs}`);
}

export function checkEmergencyPreemption(emergency: { emergency_active: boolean; emergency_callsign: string | null }, priority: number): Ruling {
  if (!emergency.emergency_active || priority >= EMERGENCY_PRIORITY) return { ok: true, reason: "no emergency preemption" };
  return refuse(`emergency ${emergency.emergency_callsign ?? ""} active: priority ${priority} is below ${EMERGENCY_PRIORITY}`.replace("  ", " "));
}

type ActiveHandoff = Pick<Handoff, "phase" | "owner_agent" | "kind" | "callsign">;

export function checkOwnership(row: ActiveHandoff | null, role: AgentRole, callsign: string): Ruling {
  if (!row) return refuse(`${callsign} is not under ${role} control; accept it first`);
  if (row.owner_agent !== role) return refuse(`${callsign} is owned by ${row.owner_agent}, not ${role}`);
  return { ok: true, reason: `${role} owns ${callsign}` };
}

export type HandoffAction = "accept" | "handoff_to_tower" | "handoff_to_departure" | "complete";

export interface HandoffTarget { phase: Phase; owner: AgentRole; kind: "arrival" | "departure" }

/** The whole ownership chain: APP to TWR to DEP, with FLOW able to take an emergency. */
export function checkHandoff(
  role: AgentRole, action: HandoffAction, callsign: string,
  row: ActiveHandoff | null, flight: Flight | null,
): Ruling<{ target: HandoffTarget }> {
  const allow = (phase: Phase, owner: AgentRole, kind: "arrival" | "departure", reason: string) =>
    ({ ok: true as const, reason, target: { phase, owner, kind } });

  switch (action) {
    case "accept":
      if (role === "TWR") {
        if (row?.phase !== "handoff_to_tower") return refuse(`${callsign} has not been handed off by Approach`);
        if (row.owner_agent === "TWR") return refuse(`TWR already owns ${callsign}`);
        return allow("handoff_to_tower", "TWR", "arrival", `TWR accepted ${callsign} from ${row.owner_agent}`);
      }
      if (role === "DEP") {
        if (row?.phase !== "handoff_to_departure") return refuse(`${callsign} has not been handed off by Tower after vacating the runway`);
        return allow("departing", "DEP", "departure", `DEP accepted ${callsign} from ${row.owner_agent}`);
      }
      if (role === "FLOW") {
        if (!isEmergency(flight?.squawk)) return refuse(`FLOW takes a flight only while it squawks an emergency; ${callsign} does not`);
        if (row && row.phase !== "approaching") return refuse(`${callsign} is already with ${row.owner_agent}`);
        return allow("approaching", "FLOW", "arrival", `FLOW took emergency flight ${callsign}`);
      }
      if (row) return refuse(`${callsign} is already owned by ${row.owner_agent}`);
      if (!flight) return refuse(`${callsign} is not airborne in the live feed`);
      if (flight.kind !== "inbound") return refuse(`${callsign} is ${flight.kind}, not inbound`);
      return allow("approaching", "APP", "arrival", `APP accepted ${callsign} at ${flight.dist_nm} nm`);

    case "handoff_to_tower":
      if (role !== "APP" && role !== "FLOW") return refuse(`${role} cannot hand a flight to Tower`);
      if (!row || row.owner_agent !== role) return refuse(row ? `${callsign} is owned by ${row.owner_agent}, not ${role}` : `${callsign} is not under ${role} control; accept it first`);
      if (row.phase !== "approaching") return refuse(`${callsign} is already in ${row.phase}`);
      return allow("handoff_to_tower", role, "arrival", `${callsign} offered to Tower`);

    case "handoff_to_departure":
      if (role !== "TWR") return refuse(`only Tower hands a flight to Departure`);
      if (row) {
        return refuse(row.phase.startsWith("on_runway")
          ? `${callsign} still holds the runway; vacate it first`
          : `${callsign} is already in ${row.phase} with ${row.owner_agent}`);
      }
      if (!flight) return refuse(`${callsign} is not airborne in the live feed`);
      if (flight.kind !== "outbound") return refuse(`${callsign} is ${flight.kind}, not a departure`);
      if (leftTerminal(flight)) return refuse(`${callsign} has already left the terminal area`);
      return allow("handoff_to_departure", "TWR", "departure", `${callsign} airborne and clear of the runways; offered to Departure`);

    case "complete":
      if (role !== "DEP") return refuse(`only Departure releases a flight from the terminal area`);
      if (!row || row.owner_agent !== "DEP" || row.phase !== "departing") return refuse(`DEP is not working ${callsign}`);
      if (flight && !leftTerminal(flight)) {
        return refuse(`${callsign} is still in the terminal area at ${flight.dist_nm} nm and ${flight.alt_ft} ft`);
      }
      return allow("completed", "DEP", row.kind, `${callsign} left the Sydney terminal area`);
  }
}

export function checkLanding(row: ActiveHandoff | null, callsign: string, flight: Flight | null): Ruling {
  if (row?.phase !== "handoff_to_tower") return refuse(`${callsign} has not been handed off by Approach`);
  if (!flight) return refuse(`${callsign} is not airborne in the live feed`);
  if (flight.dist_nm > LANDING_RANGE_NM || flight.alt_ft > LANDING_MAX_ALT_FT) {
    return refuse(`${callsign} is not on final: ${flight.dist_nm} nm out at ${flight.alt_ft} ft`);
  }
  return { ok: true, reason: `${callsign} on final at ${flight.dist_nm} nm` };
}

export function checkTakeoff(row: ActiveHandoff | null, callsign: string, surface: SurfaceFlight | null, rwy: Runway): Ruling {
  if (row) return refuse(`${callsign} is already in ${row.phase} with ${row.owner_agent}`);
  if (!surface) return refuse(`${callsign} is not on the ground at Sydney`);
  if (surface.landed) return refuse(`${callsign} has just arrived; it is not departing`);
  if (distanceToRunway(surface.x, surface.y, rwy) > 0.15) return refuse(`${callsign} is not at runway ${RUNWAYS[rwy].label}`);
  return { ok: true, reason: `${callsign} at runway ${RUNWAYS[rwy].label}` };
}

/** A runway is released on ADS-B evidence that the aircraft is off it, never on request alone. */
export function checkVacated(
  kind: "arrival" | "departure", callsign: string, rwy: Runway,
  flight: Flight | null, surface: SurfaceFlight | null, unseenSeconds: number,
): Ruling<{ next: "completed" | "handoff_to_departure" }> {
  const label = RUNWAYS[rwy].label;
  if (surface) {
    if (surface.on_strip) return refuse(`${callsign} is still on the runway at ${surface.gs_kt} kt`);
    return { ok: true, next: "completed", reason: kind === "arrival" ? `${callsign} landed and is clear of ${label}` : `${callsign} is clear of ${label}; take-off clearance cancelled` };
  }
  if (flight) {
    const climbing = flight.vs_fpm >= 300 && flight.alt_ft >= 400;
    if (kind === "departure" && (climbing || flight.dist_nm > 2)) return { ok: true, next: "handoff_to_departure", reason: `${callsign} airborne through ${flight.alt_ft} ft; ${label} clear, offered to Departure` };
    if (kind === "arrival" && climbing) return { ok: true, next: "handoff_to_departure", reason: `${callsign} went around; ${label} clear, offered to Departure` };
    return refuse(kind === "arrival" ? `${callsign} has not landed: ${flight.dist_nm} nm out at ${flight.alt_ft} ft` : `${callsign} is still over the runway`);
  }
  // One missed report is not evidence of anything; three sweeps of silence is.
  if (unseenSeconds < 45) return refuse(`${callsign} dropped out of the feed ${Math.round(unseenSeconds)} s ago; position unknown`);
  return { ok: true, next: "completed", reason: `${callsign} no longer transmitting; ${label} released` };
}
