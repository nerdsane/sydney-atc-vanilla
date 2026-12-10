"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ACTIONS, ago, PHASES, sydneyTime } from "@/lib/format";
import { MSA_FT } from "@/lib/system0";
import { AGENT_ROLES, type AgentEvent, type AgentRole, type AppState, type Clearance } from "@/lib/types";
import { PHONE, Radar, RANGES, rangeFor, separationBadge, SPEEDS, type Range, type Speed } from "./radar";

const SWEEP_MS = 15_000;

/** Ticks on the sweep, and looks once more in between for what the agents decided. */
function useLiveState(initial: AppState | null) {
  const [state, setState] = useState(initial);
  const [offset, setOffset] = useState(0);
  const [offline, setOffline] = useState(false);
  const newest = useRef(initial ? Date.parse(initial.server_now) : 0);

  const apply = useCallback((next: AppState) => {
    const at = Date.parse(next.server_now);
    if (at < newest.current) return;
    newest.current = at;
    setState(next);
    setOffset(at - Date.now());
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>, stopped = false, running = false;
    const call = async (path: string, method: string) => {
      const res = await fetch(path, { method, cache: "no-store", signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    };
    const beat = async () => {
      if (running || stopped || document.hidden) return;
      running = true;
      clearTimeout(timer);
      let wait = SWEEP_MS;
      try {
        const next: AppState = (await call("/api/tick", "POST")).state;
        if (stopped) return;
        apply(next);
        setOffline(false);
        const age = Date.parse(next.server_now) - Date.parse(next.sector.last_swept_at ?? next.server_now);
        wait = Math.min(SWEEP_MS, Math.max(2_000, SWEEP_MS - age));
        setTimeout(() => { if (!stopped && !document.hidden) call("/api/state", "GET").then(apply).catch(() => {}); }, Math.min(7_000, wait / 2));
      } catch {
        if (!stopped) setOffline(true);
      } finally {
        running = false;
        if (!stopped) timer = setTimeout(beat, wait);
      }
    };
    const wake = () => { if (!document.hidden) void beat(); };
    document.addEventListener("visibilitychange", wake);
    void beat();
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener("visibilitychange", wake); };
  }, [apply]);

  return { state, offset, offline };
}

type Tab = "radar" | "clearances";
type Tone = "green" | "red" | "neutral";

function Seg<T extends number>({ label, options, value, unit, onChange }: { label: string; options: readonly T[]; value: T; unit: string; onChange: (v: T) => void }) {
  return (
    <div className="atc-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o} type="button" aria-pressed={o === value} className={`atc-seg-btn ${o === value ? "is-active" : ""}`} onClick={() => onChange(o)}>
          {o}{unit}
        </button>
      ))}
    </div>
  );
}

const ROLE_NAMES: Record<AgentRole, string> = { APP: "Approach", TWR: "Tower · 34L × 07/25", DEP: "Departure", FLOW: "Flow / Emergency" };
const ROLE_JOBS: Record<AgentRole, string> = {
  APP: "Sequences arrivals from 45 nm and hands them to Tower.",
  TWR: "Owns runways 34L and 07/25; System 0 refuses any clearance onto a crossing runway while the other is occupied.",
  DEP: "Climbs departures out of the terminal area once Tower releases them.",
  FLOW: "Audits 7700/7600/7500 squawks and conflict pairs; takes a flight only in an emergency.",
};
const OUTCOME_WORD = { approved: "APPROVED", refused: "REFUSED", issued: "ISSUED", monitoring: "MONITORING", error: "FAILED" } as const;
const S1_BADGE = { quiet: "Quiet", watch: "Watch", escalate: "Escalate", unavailable: "Not answering" } as const;
const S1_SUMMARY = {
  quiet: "Routine airspace: no conflict found, System 2 stayed asleep ($0).",
  watch: "Traffic active but separated: kept on watch ($0 System 2 spend).",
  escalate: "Flagged live traffic for the four controller agents (APP, TWR, DEP, FLOW).",
  unavailable: "Jev did not answer; System 0 keeps ruling on every action without it.",
} as const;

const actionLine = (e: AgentEvent) => `${ACTIONS[e.action] ?? e.action}${e.callsign ? ` ${e.callsign}` : ""}: ${e.reason}.`;

export function Console({ initial }: { initial: AppState | null }) {
  const { state, offset, offline } = useLiveState(initial);
  // Starts on the server's clock so the first render matches the HTML exactly.
  const [now, setNow] = useState(initial ? Date.parse(initial.server_now) : 0);
  useEffect(() => {
    const update = () => setNow(Date.now() + offset);
    update();
    const id = setInterval(update, 500);
    return () => clearInterval(id);
  }, [offset]);

  const [tab, setTab] = useState<Tab>("radar");
  const [range, setRange] = useState<Range>(30);
  const [speed, setSpeed] = useState<Speed>(5);
  const [picked, setPicked] = useState<string | null>(null);
  // Kept whole, so a chosen clearance stays on the scope after it leaves the list.
  const [clearance, setClearance] = useState<Clearance | null>(null);

  // On a phone the radar is usually off screen when a clearance is tapped, so bring its overlay into view.
  const scope = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (clearance && matchMedia(PHONE).matches) scope.current?.scrollIntoView({ block: "start" });
  }, [clearance]);

  const sector = state?.sector;
  const flights = [...(sector?.flights ?? [])].sort((a, b) => a.dist_nm - b.dist_nm);
  const flight = flights.find((f) => f.hex === picked) ?? flights[0];

  const chooseClearance = (c: Clearance | null) => {
    const next = c && c.id !== clearance?.id ? c : null;
    setClearance(next);
    if (next) setRange(rangeFor(next));
  };
  const chooseFlight = (hex: string) => { setPicked(hex); setClearance(null); };

  const sinceSweep = sector?.last_swept_at ? now - Date.parse(sector.last_swept_at) : null;
  const left = sinceSweep === null ? null : Math.ceil((SWEEP_MS - sinceSweep) / 1000);
  const sweepBadge = offline ? "Connection lost, retrying"
    : left === null ? "Waiting for the first sweep"
    : left > 0 ? `Next sweep in ${Math.min(15, left)}s`
    : sinceSweep! > 60_000 ? `Last sweep ${Math.round(sinceSweep! / 60_000)} min ago` : "Sweeping now…";
  const fixAgo = sinceSweep === null ? "—" : sinceSweep < 60_000 ? `${Math.max(0, Math.floor(sinceSweep / 1000))}s ago` : `${Math.floor(sinceSweep / 60_000)}m ago`;
  const live = Boolean(sector && !sector.feed_error && !offline);

  const rwy34l = sector?.rwy_34l_callsign ?? "", rwy07 = sector?.rwy_07_callsign ?? "";
  const locked = Boolean(rwy34l || rwy07);
  const totalClearances = state ? state.clearance_totals.approved + state.clearance_totals.refused : 0;

  const failing = state ? AGENT_ROLES.filter((r) => state.reports[r]?.outcome === "error") : [];
  const latestBy = (role: AgentRole) => state?.events.find((e) => e.agent_role === role && e.outcome !== "monitoring");
  const handoffCount = state?.handoffs.reduce((n, h) => n + h.handoff_count, 0) ?? 0;

  const agents = AGENT_ROLES.map((role) => {
    const owns = state?.handoffs.filter((h) => h.owner_agent === role) ?? [];
    const report = state?.reports[role];
    const event = latestBy(role);
    let verdict = event?.callsign ? `${event.callsign} · S0 ${OUTCOME_WORD[event.outcome]}` : "";
    let tone: Tone = event?.outcome === "refused" || event?.outcome === "error" ? "red" : event ? "green" : "neutral";
    if (role === "TWR") { verdict = locked ? "S0 · intersection locked" : "S0 · 34L + 07/25 ≤ 1 holds"; tone = "green"; }
    if (role === "FLOW") {
      verdict = sector?.emergency_active ? `${sector.emergency_callsign} · priority ≥ 100 only` : "No active emergency";
      tone = sector?.emergency_active ? "red" : "neutral";
    }
    if (report?.outcome === "error") { verdict = `Not answering · ${report.reason}`; tone = "red"; }
    const status = role === "APP" ? `${owns.length} inbound tracked`
      : role === "TWR" ? (rwy34l ? `34L held by ${rwy34l}` : rwy07 ? `07/25 held by ${rwy07}` : "Both crossing runways free")
      : role === "DEP" ? `${owns.length} climbing out`
      : `${sector?.emergency_seen ?? 0} emergency squawks · ${sector?.conflict_pairs ?? 0} close pairs`;
    return { role, owns, status, note: event ? actionLine(event) : ROLE_JOBS[role], verdict, tone };
  });

  const s1 = sector?.s1_verdict;
  const s1Tone: Tone = s1 === "unavailable" ? "red" : s1 === "watch" || !s1 ? "neutral" : "green";
  const s1Badge = s1 ? `${S1_BADGE[s1]}${sector?.s1_lead != null && s1 !== "unavailable" ? ` · ${Math.round(sector.s1_lead / 10)}%` : ""}` : "Waiting";
  const latestAgent = state?.events.find((e) => e.source === "agent");
  const s2Badge = state?.s2_running ? "APP · TWR · DEP · FLOW live" : failing.length === 4 ? "Not answering" : `${sector?.s2_runs ?? 0} runs`;
  const s2Tone: Tone = state?.s2_running ? "green" : failing.length ? "red" : "neutral";
  const s2Body = state?.s2_running ? "APP, TWR, DEP and FLOW are deciding on live Sydney traffic right now."
    : failing.length ? `${failing.length} of 4 not answering: ${state!.reports[failing[0]!]!.reason}. System 0 keeps ruling on traffic without them.`
    : latestAgent ? `Latest: ${latestAgent.agent_role} · ${actionLine(latestAgent)}`
    : "Standby: the four agents wake when System 1 escalates live traffic.";

  return (
    <div className="atc-shell">
      <div className="atc-wrap">
        <header className="atc-topbar">
          <div className="atc-brand">
            <h1 className="atc-title">SYDNEY ATC</h1>
            <span className="atc-live-chip">
              <span className={`atc-dot ${live ? "" : "is-warn"}`} />
              {sector ? (
                <span>{sector.airborne_count.toLocaleString("en-AU")} airborne · <span className="atc-wide">15s live feed · </span>{sector.s2_runs.toLocaleString("en-AU")} <span className="atc-wide">agent </span>runs</span>
              ) : "Connecting to SYD…"}
            </span>
          </div>
          <nav className="atc-tabs" aria-label="Views">
            <button type="button" aria-pressed={tab === "radar"} className={`atc-tab ${tab === "radar" ? "is-active" : ""}`} onClick={() => setTab("radar")}>Live Radar</button>
            <button type="button" aria-pressed={tab === "clearances"} className={`atc-tab ${tab === "clearances" ? "is-active" : ""}`} onClick={() => setTab("clearances")}>
              Clearances<span className="atc-tab-count">{totalClearances}</span>
            </button>
          </nav>
        </header>

        {tab === "radar" && (
          <div className="atc-main-grid">
            <div className="atc-col">
              <div className="atc-radar-frame" ref={scope}>
                <div className="atc-radar-overlay-top">
                  <div className="atc-radar-badge">
                    <span className={`atc-dot ${live ? "" : "is-warn"}`} />
                    <span>SYD · {range}nm</span>
                    <span style={{ opacity: 0.55 }}>·</span>
                    <span style={{ opacity: 0.78 }}>fix {fixAgo}</span>
                  </div>
                  <div className="atc-radar-stack">
                    <div className="atc-radar-badge atc-sweep-badge" aria-live="polite">{sweepBadge}</div>
                    <div className={`atc-radar-badge atc-rwy-badge ${locked ? "is-locked" : ""}`} aria-label="Crossing runway occupancy">
                      <span className={rwy34l ? "is-busy" : undefined}>34L: {rwy34l || "FREE"}</span>
                      <span style={{ opacity: 0.55 }}>·</span>
                      <span className={rwy07 ? "is-busy" : undefined}>07/25: {rwy07 || "FREE"}</span>
                    </div>
                  </div>
                  <div className="atc-radar-controls">
                    <Seg label="Radar range" options={RANGES} value={range} unit="nm" onChange={setRange} />
                    <Seg label="Motion speed" options={SPEEDS} value={speed} unit="x" onChange={setSpeed} />
                  </div>
                </div>

                {clearance && (
                  <div className={`atc-preview-banner ${clearance.status === "refused" ? "is-refused" : ""}`}>
                    <span className={`atc-dot ${clearance.status === "refused" ? "is-red" : ""}`} />
                    <span>
                      4D {clearance.status.toUpperCase()} · {clearance.callsign_1}/{clearance.callsign_2} · min {Math.sqrt(clearance.future_sq_nm).toFixed(1)} nm / {Math.round(clearance.future_dalt_ft)} ft
                    </span>
                    <button type="button" className="atc-preview-close" onClick={() => setClearance(null)} aria-label="Close overlay">×</button>
                  </div>
                )}

                <Radar state={state} clockOffset={offset} range={range} speed={speed} clearance={clearance} selected={flight?.hex ?? null} onSelect={chooseFlight} />

                {flight && (
                  <div className="atc-radar-hud">
                    <span>
                      <span className="atc-hud-callsign">{flight.callsign}</span>{" "}
                      <span className="atc-hud-meta">({flight.type ?? "---"}) · SYD</span>
                    </span>
                    <span>
                      {Math.round(flight.alt_ft).toLocaleString("en-AU")} ft{" "}
                      <span className="atc-hud-meta">
                        ({flight.vs_fpm >= 0 ? "+" : ""}{flight.vs_fpm} fpm) · {Math.round(flight.gs_kt)} kt · HDG {Math.round(flight.track_deg) % 360}°
                      </span>
                    </span>
                  </div>
                )}
              </div>

              <div className="atc-flight-strip" aria-label="Aircraft in sector">
                {flights.slice(0, 14).map((f) => (
                  <button key={f.hex} type="button" aria-pressed={f.hex === flight?.hex} className={`atc-flight-chip ${f.hex === flight?.hex ? "is-selected" : ""}`} onClick={() => chooseFlight(f.hex)}>
                    <span>{f.callsign}</span>
                    <span className="atc-flight-chip-sub">{f.alt_ft >= 1000 ? `${(f.alt_ft / 1000).toFixed(1)}k ft` : `${Math.round(f.alt_ft)} ft`} · {Math.round(f.gs_kt)} kt</span>
                  </button>
                ))}
              </div>

              <section className="atc-agents" aria-label="Four controller agents">
                <div className="atc-agents-head">
                  <span className="atc-agents-title">Tower Console · 4 Agents</span>
                  <span className="atc-agents-sub">{state?.s2_running ? "Run in progress" : sector?.last_s2_at ? `Last run ${ago(sector.last_s2_at, now)}` : "Autonomous · no manual triggers"}</span>
                </div>
                <div className="atc-agent-grid">
                  {agents.map((a) => (
                    <div key={a.role} className={`atc-agent ${a.owns.length ? "is-owning" : ""}`}>
                      <div className="atc-agent-top">
                        <span className="atc-agent-role">{a.role}</span>
                        <span className="atc-agent-name">{ROLE_NAMES[a.role]}</span>
                      </div>
                      <div className="atc-agent-status">{a.status}</div>
                      {a.owns.length > 0 && (
                        <div className="atc-agent-owns">
                          {a.owns.slice(0, 3).map((h) => (
                            <button key={h.id} type="button" className="atc-chip" onClick={() => { const f = flights.find((x) => x.callsign === h.callsign); if (f) chooseFlight(f.hex); }}>
                              {h.callsign}{h.assigned_runway !== "none" ? ` · ${h.assigned_runway === "07" ? "07/25" : "34L"}` : ""}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="atc-agent-note">{a.note}</div>
                      {a.verdict && <div className={`atc-agent-verdict is-${a.tone}`}>{a.verdict}</div>}
                    </div>
                  ))}
                </div>
                <div className="atc-handoffs">
                  <div className="atc-handoffs-title">Handoffs · APP → TWR → DEP</div>
                  {!state?.handoffs.length ? (
                    <div className="atc-handoff-empty">No flight under a controller right now. The agents take one on their next escalated run.</div>
                  ) : (
                    state.handoffs.slice(0, 5).map((h) => (
                      <div key={h.id} className="atc-handoff-row">
                        <span className="atc-handoff-call">{h.callsign}</span>
                        <span className="atc-badge is-green">{PHASES[h.phase]}</span>
                        <span className="atc-handoff-meta">
                          {h.owner_agent} · RWY {h.assigned_runway === "none" ? "—" : h.assigned_runway === "07" ? "07/25" : "34L"} · {h.handoff_count} handoffs{h.priority >= 100 ? " · FLOW priority" : ""}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </section>
            </div>

            <aside className="atc-console">
              <div className="atc-console-head">
                <div className="atc-console-title-row">
                  <h2 className="atc-console-title">Sydney · SYD</h2>
                  <span className="atc-console-sub">{sector?.conflict_pairs ?? 0} close pairs</span>
                </div>
                <div className="atc-kv-bar">
                  <div className="atc-kv">
                    <span className="atc-kv-label">RWY 34L</span>
                    <span className={`atc-kv-val ${rwy34l || rwy07 ? "" : "is-green"}`}>{rwy34l || (rwy07 ? "Locked" : "Free")}</span>
                  </div>
                  <div className="atc-kv">
                    <span className="atc-kv-label">RWY 07/25</span>
                    <span className={`atc-kv-val ${rwy07 || rwy34l ? "" : "is-green"}`}>{rwy07 || (rwy34l ? "Locked" : "Free")}</span>
                  </div>
                  <div className="atc-kv">
                    <span className="atc-kv-label">MSA Floor</span>
                    <span className="atc-kv-val">{MSA_FT.toLocaleString("en-AU")} ft</span>
                  </div>
                  <div className="atc-kv">
                    <span className="atc-kv-label">Emergency</span>
                    <span className={`atc-kv-val ${sector?.emergency_active ? "is-red" : ""}`}>{sector?.emergency_active ? sector.emergency_callsign : "None"}</span>
                  </div>
                </div>
              </div>

              <div className="atc-pipeline">
                <div className="atc-stage">
                  <div className="atc-stage-head">
                    <span className="atc-stage-label"><span className="atc-stage-num">S1</span>Jev Triage</span>
                    <span className={`atc-badge ${s1Tone === "neutral" ? "" : `is-${s1Tone}`}`}>{s1Badge}</span>
                  </div>
                  <div className="atc-stage-body">{s1 ? S1_SUMMARY[s1] : "Waiting for the next live radar sweep."}{sector?.s1_note ? ` ${sector.s1_note}.` : ""}</div>
                  <div className="atc-stage-foot">
                    Every ~40s · last {ago(sector?.last_s1_at ?? null, now)} · {sector?.s1_skipped ?? 0} skipped ($0 S2) · {sector?.s1_escalated ?? 0} escalated
                  </div>
                </div>

                <div className="atc-stage">
                  <div className="atc-stage-head">
                    <span className="atc-stage-label"><span className="atc-stage-num">S2</span>4 Controller Agents</span>
                    <span className={`atc-badge ${s2Tone === "neutral" ? "" : `is-${s2Tone}`}`}>{s2Badge}</span>
                  </div>
                  <div className="atc-stage-body">{s2Body}</div>
                  <div className="atc-stage-foot">
                    {state?.handoffs.length ?? 0} flights under control · {handoffCount} handoffs · wakes on Jev escalate · last run {ago(sector?.last_s2_at ?? null, now)}
                  </div>
                </div>

                <div className="atc-stage">
                  <div className="atc-stage-head">
                    <span className="atc-stage-label"><span className="atc-stage-num is-s0">S0</span>Deterministic Code</span>
                    <span className="atc-badge">TypeScript + SQL</span>
                  </div>
                  <div className="atc-stage-body">
                    {sector?.feed_error ? `Feed interrupted: ${sector.feed_error}. Clearances stop when positions are 90 s old. ` : ""}
                    Crossing-runway exclusivity, controller handoff ownership and 4D separation are ruled on in code before any agent action lands
                    {state ? `: ${state.clearance_totals.approved} approved, ${state.clearance_totals.refused} refused.` : "."}
                  </div>
                  {state && state.clearances.length > 0 && (
                    <div className="atc-feed-list">
                      {state.clearances.slice(0, 4).map((c) => (
                        <ClearanceRow key={c.id} c={c} active={clearance?.id === c.id} onClick={() => chooseClearance(c)} />
                      ))}
                    </div>
                  )}
                  <div className="atc-stage-foot">
                    {state?.clearances.length ? "Click any clearance above to overlay its 4D trajectory on the radar." : "No vectors proposed yet. They appear here as Approach and Departure work the traffic."}
                  </div>
                </div>
              </div>
            </aside>
          </div>
        )}

        {tab === "clearances" && (
          <section className="atc-card">
            <div className="atc-card-head">
              <h2 className="atc-card-title">Verified Clearances ({totalClearances})</h2>
              <span className="atc-badge is-green">Click any row to inspect on radar</span>
            </div>
            <div className="atc-table-wrap">
              <table className="atc-table">
                <thead>
                  <tr>
                    <th>Verdict</th>
                    <th>Agent</th>
                    <th>Aircraft Pair</th>
                    <th>Start Spacing</th>
                    <th>Min 5m Spacing</th>
                    <th>Floor</th>
                    <th>Decision &amp; System 0 Ruling</th>
                    <th>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {state?.clearances.map((c) => (
                    <tr key={c.id} style={{ cursor: "pointer" }} onClick={() => { setClearance(c); setRange(rangeFor(c)); setTab("radar"); }}>
                      <td><span className={`atc-badge ${c.status === "approved" ? "is-green" : "is-red"}`}>{c.status === "approved" ? "Approved" : "Refused"}</span></td>
                      <td className="atc-mono" data-label="Agent">{c.agent_role}{c.source === "api" ? " · API" : ""}</td>
                      <td className="atc-mono"><strong>{c.callsign_1}</strong> / {c.callsign_2}</td>
                      <td className="atc-mono" data-label="Start spacing">{Math.sqrt(c.now_sq_nm).toFixed(1)} nm · {Math.round(c.now_dalt_ft)} ft</td>
                      <td className="atc-mono" data-label="Min 5m spacing">{Math.sqrt(c.future_sq_nm).toFixed(1)} nm · {Math.round(c.future_dalt_ft)} ft</td>
                      <td className="atc-mono" data-label="Floor">{c.above_floor ? "OK" : "BREACH"}</td>
                      <td>{c.agent_note ? `${c.agent_note} — ` : ""}{c.verdict_reason}</td>
                      <td className="atc-mono">{sydneyTime(c.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        <p className="atc-footnote">
          Aircraft data from <a href="https://adsb.fi">adsb.fi</a>. A shadow exercise on public ADS-B data: no aircraft hears these controllers. Not for navigation.
        </p>
      </div>
    </div>
  );
}

function ClearanceRow({ c, active, onClick }: { c: Clearance; active: boolean; onClick: () => void }) {
  const refused = c.status === "refused";
  return (
    <button type="button" aria-pressed={active} className={`atc-feed-row ${active ? "is-active" : ""} ${refused ? "is-refused" : ""}`} onClick={onClick}>
      <div className="atc-feed-top">
        <span>{c.callsign_1} / {c.callsign_2}</span>
        <span className={`atc-badge ${refused ? "is-red" : "is-green"}`}>{refused ? "Refused" : "Approved"} · {separationBadge(c)}</span>
      </div>
      <div className="atc-feed-note">{c.agent_note || c.verdict_reason}</div>
    </button>
  );
}
