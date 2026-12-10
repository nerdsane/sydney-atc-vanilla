import "server-only";
/**
 * The heartbeat. Any number of browsers and the cron can call it at once: each
 * stage is claimed by one atomic update, so the feed, Jev and the agents run
 * at their own pace however many people are watching.
 */
import { query } from "./db";
import { runCycle, type AgentRun } from "./agents";
import { emitDenEvent } from "./den";
import { triage } from "./jev";
import { commitSweep } from "./operations";
import { readActiveHandoffs, readSector } from "./state";
import { ADSB_URL, parseSweep, RUNWAYS } from "./system0";
import type { SectorState } from "./types";

/** Just under the nominal period, so a caller arriving on the beat is not turned away. */
const EVERY = { sweep: 14, s1: 40, s2: 40 } as const;
/** Active traffic gets a cycle at least this often even if Jev never escalates. */
const S2_ACTIVE_SECONDS = 55;

async function claim(stage: keyof typeof EVERY): Promise<boolean> {
  const rows = await query(
    `UPDATE sector_state SET ${stage}_claimed_at = now()
     WHERE id = 'syd' AND (${stage}_claimed_at IS NULL OR ${stage}_claimed_at <= now() - make_interval(secs => $1)) RETURNING id`, [EVERY[stage]]);
  return rows.length === 1;
}

async function sweep(): Promise<boolean> {
  if (!(await claim("sweep"))) return false;
  try {
    const res = await fetch(ADSB_URL, { signal: AbortSignal.timeout(8000), cache: "no-store", headers: { "User-Agent": "sydney-atc-demo" } });
    if (!res.ok) throw new Error(`ADS-B feed answered HTTP ${res.status}`);
    const payload = await res.json();
    const committed = await commitSweep((previous) => parseSweep(payload, previous));
    await emitDenEvent({
      by: "s0.adsb_feed",
      kind: "sweep",
      airborne_count: committed.airborne_count,
      total_seen: committed.total_seen,
      conflict_pairs: committed.conflicts.length,
      emergencies: committed.emergencies.length,
    });
    return true;
  } catch (e) {
    // The last good picture stays; its age shows, and S0 stops clearing on it.
    const reason = e instanceof Error ? (e.name === "TimeoutError" ? "ADS-B feed timed out" : e.message) : "ADS-B feed failed";
    console.error("sweep failed:", reason);
    await query("UPDATE sector_state SET feed_error = $1, updated_at = now() WHERE id = 'syd'", [reason]);
    return false;
  }
}

function summarise(s: SectorState, managed: number): string {
  const holder = s.rwy_34l_callsign ? `${RUNWAYS["34L"].label} occupied by ${s.rwy_34l_callsign}, 07/25 locked`
    : s.rwy_07_callsign ? `07/25 occupied by ${s.rwy_07_callsign}, 34L locked` : "34L and 07/25 both free";
  const nearest = s.flights.filter((f) => f.kind !== "transit").slice(0, 10)
    .map((f) => `${f.callsign} ${f.kind} ${f.dist_nm.toFixed(0)}nm ${f.alt_ft}ft ${f.vs_fpm}fpm`).join("; ");
  return `Sydney YSSY live traffic. Airborne within 100 nm: ${s.airborne_count}. Conflict pairs: ${s.conflict_pairs}. ` +
    `Emergency squawks: ${s.emergency_seen}. Runways: ${holder}. Flights under control: ${managed}. Nearest: ${nearest || "none"}.`;
}

export interface TickResult { swept: boolean; triaged: string | null; s2_due: boolean }

/** Sweeps and triages, and says whether the caller has won the right to run the agents. */
export async function tick(): Promise<TickResult> {
  const swept = await sweep();
  const [sector, handoffs] = await Promise.all([readSector(), readActiveHandoffs()]);
  const age = (iso: string | Date | null) => (iso ? (Date.now() - new Date(iso).getTime()) / 1000 : Infinity);

  let triaged: string | null = null;
  if (age(sector.last_swept_at) < 60 && (await claim("s1"))) {
    const t = await triage(summarise(sector, handoffs.length));
    triaged = t.verdict;
    await query(
      `UPDATE sector_state SET s1_verdict = $1::text, s1_lead = $2, s1_note = $3, last_s1_at = now(), updated_at = now(),
         s1_escalated = s1_escalated + ($1::text = 'escalate')::int, s1_skipped = s1_skipped + ($1::text IN ('quiet','watch'))::int WHERE id = 'syd'`,
      [t.verdict, t.lead, t.note]);
    await emitDenEvent({
      by: "s1.jev",
      kind: "s1_triage",
      verdict: t.verdict,
      lead: t.lead,
      note: t.note,
      airborne_count: sector.airborne_count,
      conflict_pairs: sector.conflict_pairs,
    });
  }
  const active = handoffs.length > 0 || sector.flights.some((f) => f.kind !== "transit" && f.dist_nm <= 45);
  const wanted = triaged === "escalate" || (active && age(sector.last_s2_at) >= S2_ACTIVE_SECONDS);
  const s2_due = wanted && age(sector.last_swept_at) < 60 && (await claim("s2"));
  return { swept, triaged, s2_due };
}

/** For POST /api/agents/cycle: same claim, so it cannot run the agents any faster. */
export async function cycleNow(): Promise<AgentRun[] | null> {
  await sweep();
  return (await claim("s2")) ? runCycle() : null;
}
