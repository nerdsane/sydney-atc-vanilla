"use client";

import { useEffect, useState } from "react";
import { check4DSeparation, isEmergencySquawk, velocity, type SeparationResult } from "@/lib/system0";
import type { AppState, Clearance, Flight } from "@/lib/types";

export const RANGES = [15, 30, 60, 100] as const;
export type Range = (typeof RANGES)[number];
export const SPEEDS = [1, 5, 10, 20] as const;
export type Speed = (typeof SPEEDS)[number];

const CX = 400, CY = 260, R = 206;
/** Half the side of the square the phone layout shows: the outer ring plus room for an aircraft on it. */
const HALF = 228;
/** Matches the phone breakpoint in globals.css. */
export const PHONE = "(max-width: 768px)";
const FRAME_MS = 33;
const SWEEP_MS = 15_000;
/** Past this the sweep is overdue, so aircraft hold instead of running on into guesswork. */
const MAX_AHEAD_MS = 20_000;
const MONO = "ui-monospace, monospace";
const GREEN = "#22c55e", RED = "#ef4444", WHITE = "#f4f4f5", RING = "#a1a1aa", SCOPE = "#07090b";

// Airplane silhouette pointing north, centred on (0,0).
const PLANE_PATH =
  "M0,-9.5 L1.6,-2.2 L9.0,1.6 L9.0,3.4 L1.6,1.5 L1.4,6.0 L4.2,7.6 L4.2,9.1 L0,7.7 L-4.2,9.1 L-4.2,7.6 L-1.4,6.0 L-1.6,1.5 L-9.0,3.4 L-9.0,1.6 L-1.6,-2.2 Z";

export function clearanceGeometry(c: Clearance) {
  const a = { x: c.x1, y: c.y1, alt: c.alt1, vx: c.vx1, vy: c.vy1, vs: c.vs1 };
  const b = { x: c.x2, y: c.y2, alt: c.alt2, vx: c.vx2, vy: c.vy2, vs: c.vs2 };
  const at = (k: typeof a, t: number) => ({ x: k.x / 10 + (k.vx * t) / 36000, y: k.y / 10 + (k.vy * t) / 36000 });
  const result: SeparationResult = check4DSeparation(a, b, c.horizon_min, c.min_safe_alt_ft);
  return { result, first: (t: number) => at(a, t), second: (t: number) => at(b, t), horizon: c.horizon_min * 60 };
}

/** The smallest range that shows both trajectories end to end. */
export function rangeFor(c: Clearance): Range {
  const g = clearanceGeometry(c);
  const reach = Math.max(...[0, g.horizon].flatMap((t) => [g.first(t), g.second(t)]).map((p) => Math.hypot(p.x, p.y)));
  return RANGES.find((r) => r >= reach * 1.05) ?? 100;
}

/** Shortest honest summary of how far apart a clearance keeps the pair. */
export function separationBadge(c: Clearance): string {
  if (!c.above_floor) return "below MSA";
  const nm = Math.sqrt(c.future_sq_nm);
  if (nm >= 5) return `${nm.toFixed(1)} nm`;
  if (c.future_dalt_ft >= 1000) return `${Math.round(c.future_dalt_ft).toLocaleString("en-AU")} ft vert`;
  return `${nm.toFixed(1)} nm · ${Math.round(c.future_dalt_ft)} ft`;
}

interface Props {
  state: AppState | null;
  /** Server clock minus this browser's clock, in ms. */
  clockOffset: number;
  range: Range;
  speed: Speed;
  clearance: Clearance | null;
  selected: string | null;
  onSelect: (hex: string) => void;
}

/** ~30 fps clock for dead-reckoned motion and the sweep hand. */
function useFrameClock(offset: number) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    let raf = 0, last = 0;
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      if (t - last < FRAME_MS) return;
      last = t;
      setNow(Date.now() + offset);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [offset]);
  return now;
}

function useMedia(query: string) {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const q = matchMedia(query);
    const set = () => setMatches(q.matches);
    set();
    q.addEventListener("change", set);
    return () => q.removeEventListener("change", set);
  }, [query]);
  return matches;
}

/** Where a flight has got to since its last fix, run ahead at `speed` times real time. */
export function deadReckon(f: Flight, sweptAt: number, now: number, speed: number): Flight {
  const sec = (Math.min(Math.max(0, now - sweptAt), MAX_AHEAD_MS) * speed) / 1000;
  if (sec <= 0) return f;
  const { vx, vy } = velocity(f.gs_kt, f.track_deg);
  return { ...f, x: f.x + (vx * sec) / 3600, y: f.y + (vy * sec) / 3600, alt_ft: Math.max(0, Math.round(f.alt_ft + (f.vs_fpm / 60) * sec)) };
}

export function Radar({ state, clockOffset, range, speed, clearance, selected, onSelect }: Props) {
  const now = useFrameClock(clockOffset);
  const still = useMedia("(prefers-reduced-motion: reduce)");
  const square = useMedia(PHONE);
  // On a narrow screen the scope shrinks, so lettering and aircraft grow to stay readable (12px or more at 375px).
  const small = useMedia("(max-width: 560px)");
  const k = small ? 1.65 : 1, planeK = small ? 1.2 : 1;
  const sector = state?.sector;
  const sweptAt = sector?.last_swept_at ? Date.parse(sector.last_swept_at) : 0;
  const scale = R / range;
  const X = (x: number) => CX + x * scale, Y = (y: number) => CY - y * scale;

  const flights = (sector?.flights ?? []).map((f) => (now && sweptAt ? deadReckon(f, sweptAt, now, speed) : f));
  const where = new Map(flights.map((f) => [f.callsign, f]));
  const rwy34l = sector?.rwy_34l_callsign ?? "", rwy07 = sector?.rwy_07_callsign ?? "";
  const locked = Boolean(rwy34l || rwy07);
  const dim = clearance ? 0.22 : 1;
  const sweepAngle = sweptAt && now ? (((now - sweptAt) % SWEEP_MS) / SWEEP_MS) * 360 : 0;

  // Crossing runways 34L/16R (335°) × 07/25 (065°), drawn schematically at the scope centre.
  const ends = (bearing: number, half: number) => {
    const r = (bearing * Math.PI) / 180, dx = Math.sin(r) * half, dy = -Math.cos(r) * half;
    return { x1: CX - dx, y1: CY - dy, x2: CX + dx, y2: CY + dy };
  };
  const r34 = ends(335, 34), r07 = ends(65, 24);
  const stroke34 = rwy34l ? GREEN : rwy07 ? "#52525b" : RING;
  const stroke07 = rwy07 ? GREEN : rwy34l ? "#52525b" : RING;

  return (
    <svg viewBox={square ? `${CX - HALF} ${CY - HALF} ${HALF * 2} ${HALF * 2}` : "0 0 800 520"} preserveAspectRatio="xMidYMid slice" className="atc-radar-svg" role="img" aria-label={`Sydney terminal radar, ${range} nm range, ${flights.length} live aircraft`}>
      <defs>
        <clipPath id="atcScopeClip"><circle cx={CX} cy={CY} r={R + 14} /></clipPath>
        <linearGradient id="atcSweepGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor={GREEN} stopOpacity="0" />
          <stop offset="100%" stopColor={GREEN} stopOpacity="0.16" />
        </linearGradient>
      </defs>

      <g stroke="rgba(255,255,255,0.12)" fill="none">
        <line x1={CX} y1={CY - R - 10} x2={CX} y2={CY + R + 10} strokeWidth="0.7" />
        <line x1={CX - R - 10} y1={CY} x2={CX + R + 10} y2={CY} strokeWidth="0.7" />
        <circle cx={CX} cy={CY} r={R / 3} strokeWidth="0.8" strokeDasharray="2 4" />
        <circle cx={CX} cy={CY} r={(R * 2) / 3} strokeWidth="0.8" strokeDasharray="2 4" />
        <circle cx={CX} cy={CY} r={R} stroke="rgba(255,255,255,0.22)" strokeWidth="1" />
      </g>

      {/* One turn of the hand is one 15 s sweep of the feed. */}
      {!still && sweptAt > 0 && (
        <g transform={`rotate(${sweepAngle} ${CX} ${CY})`} style={{ pointerEvents: "none" }}>
          <path d={`M${CX},${CY} L${CX},${CY - R} A${R},${R} 0 0,1 ${CX + 118},${CY - 169} Z`} fill="url(#atcSweepGrad)" />
          <line x1={CX} y1={CY} x2={CX + 118} y2={CY - 169} stroke={GREEN} strokeOpacity="0.45" strokeWidth="1.2" />
        </g>
      )}

      <g fontSize={10 * k} fontFamily={MONO} fill={RING}>
        <text x={CX + 6} y={CY - R / 3 + 12 * k}>{Math.round(range / 3)}nm</text>
        <text x={CX + 6} y={CY - (R * 2) / 3 + 12 * k}>{Math.round((range * 2) / 3)}nm</text>
        <text x={CX + 6} y={CY - R + 13 * k}>{range}nm</text>
      </g>

      <g opacity={dim}>
        <line {...r34} stroke={stroke34} strokeWidth={rwy34l ? 6 : 4.5} />
        <line {...r07} stroke={stroke07} strokeWidth={rwy07 ? 6 : 4.5} />
        <line {...r34} stroke={SCOPE} strokeWidth="0.8" strokeDasharray="4 4" />
        <line {...r07} stroke={SCOPE} strokeWidth="0.8" strokeDasharray="4 4" />
        <circle cx={CX} cy={CY} r={locked ? 6 : 3.5} fill={locked ? SCOPE : WHITE} stroke={locked ? GREEN : "none"} strokeWidth="2" className={locked ? "atc-rwy-lock" : undefined} />
        <g fill={RING} fontSize={9.5 * k} fontFamily={MONO}>
          <text x={r34.x1 + 4} y={r34.y1 + 12 * k} fontWeight="700">34L</text>
          <text x={r34.x2 - 22 * k} y={r34.y2 - 4}>16R</text>
          <text x={r07.x1 - 16 * k} y={r07.y1 + 12 * k} fontWeight="700">07</text>
          <text x={r07.x2 + 3} y={r07.y2 - 3} fontWeight="700">25</text>
        </g>
      </g>

      <g clipPath="url(#atcScopeClip)" opacity={dim}>
        {(sector?.conflicts ?? []).map((p) => {
          const a = where.get(p.a), b = where.get(p.b);
          if (!a || !b) return null;
          return <line key={`${p.a}-${p.b}`} x1={X(a.x)} y1={Y(a.y)} x2={X(b.x)} y2={Y(b.y)} stroke={RED} strokeWidth="1.4" strokeDasharray="3 3" opacity="0.85" />;
        })}
      </g>

      {/* The square view ends just past the outer ring, so there the larger callsign tags need no round clip. */}
      <g clipPath={square ? undefined : "url(#atcScopeClip)"} opacity={dim}>
        {flights
          .filter((f) => Math.hypot(f.x, f.y) <= range * 1.06)
          .sort((a, b) => Number(a.hex === selected) - Number(b.hex === selected))
          .map((f) => {
            const x = X(f.x), y = Y(f.y);
            const isSel = f.hex === selected;
            const isEmg = isEmergencySquawk(f.squawk) || (sector?.emergency_active && sector.emergency_callsign === f.callsign);
            const color = isEmg ? RED : isSel ? GREEN : WHITE;
            const trail = f.gs_kt > 20 ? Math.min(34, Math.max(10, f.gs_kt / 16)) : 0;
            const leader = f.gs_kt > 20 ? Math.min(24, Math.max(8, f.gs_kt / 22)) : 0;
            const lx = x > CX + (small ? 40 : 90) ? x - 110 * k : x + 14 * k;
            const ly = Math.max(y - 10 * k, CY - HALF + 13 * k);
            return (
              <g key={f.hex} style={{ cursor: "pointer" }} onClick={() => onSelect(f.hex)}>
                <circle cx={x} cy={y} r={small ? 25 : 18} fill="transparent" />
                {isSel && <circle cx={x} cy={y} r={15 * planeK} fill="rgba(34, 197, 94, 0.14)" stroke={GREEN} strokeWidth="1.5" strokeDasharray="3 3" />}
                <g transform={`translate(${x},${y}) rotate(${f.track_deg}) scale(${planeK})`}>
                  {trail > 0 && (
                    <>
                      <line x1="0" y1="9" x2="0" y2={9 + trail * 0.5} stroke={color} strokeWidth={isSel ? 1.8 : 1.2} strokeOpacity={isSel ? 0.55 : 0.28} />
                      <line x1="0" y1={9 + trail * 0.5} x2="0" y2={9 + trail} stroke={color} strokeWidth="1" strokeOpacity={isSel ? 0.25 : 0.11} />
                    </>
                  )}
                  {leader > 0 && <line x1="0" y1="-10" x2="0" y2={-(10 + leader)} stroke={color} strokeWidth={isSel ? 1.3 : 0.9} strokeOpacity={isSel ? 0.8 : 0.3} strokeDasharray="2 2" />}
                  <path d={PLANE_PATH} transform={`scale(${isSel ? 1.25 : 0.95})`} fill={color} stroke={SCOPE} strokeWidth="0.6" />
                </g>
                {(isSel || isEmg) && (
                  <g transform={`translate(${lx},${ly}) scale(${k})`}>
                    <rect x="-5" y="-11" width="102" height="18" rx="4" fill="rgba(7,9,11,0.92)" stroke={color} strokeWidth="0.9" />
                    <text x="1" y="2" fill={color} fontSize="10.5" fontFamily={MONO} fontWeight="700">
                      {f.callsign} {isEmg && f.squawk ? `SQ${f.squawk}` : `${Math.round(f.alt_ft / 1000)}k`}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
      </g>

      {clearance && <ClearanceOverlay clearance={clearance} X={X} Y={Y} k={k} square={square} />}
    </svg>
  );
}

/** Both 5-minute trajectories exactly as System 0 judged them, on the scope's own scale. */
function ClearanceOverlay({ clearance: c, X, Y, k, square }: { clearance: Clearance; X: (x: number) => number; Y: (y: number) => number; k: number; square: boolean }) {
  const g = clearanceGeometry(c);
  const times = g.result.steps.map((s) => s.t);
  const line = (at: typeof g.first) => times.map((t) => `${X(at(t).x)},${Y(at(t).y)}`).join(" ");
  const isRef = c.status === "refused";
  const stroke = isRef ? RED : GREEN;
  const lost = g.result.steps.find((s) => !s.separated);
  const worst = lost ?? g.result.tightest;
  const w1 = g.first(worst.t), w2 = g.second(worst.t);
  const mid = [(X(w1.x) + X(w2.x)) / 2, (Y(w1.y) + Y(w2.y)) / 2];
  const s1 = [X(g.first(0).x), Y(g.first(0).y)], e1 = [X(g.first(g.horizon).x), Y(g.first(g.horizon).y)];
  const s2 = [X(g.second(0).x), Y(g.second(0).y)], e2 = [X(g.second(g.horizon).x), Y(g.second(g.horizon).y)];
  const tag = isRef
    ? lost ? `CONFLICT +${(lost.t / 60).toFixed(2).replace(/\.00$/, "")}m` : "BELOW MSA"
    : `CLEAR · ${separationBadge(c)}`;
  // The square view has no margin beside the scope: callsigns are held inside it, the northern one above
  // its aircraft and the other below, and the verdict sits at the foot, clear of both.
  const firstAbove = !square || s1[1]! <= s2[1]!;
  const above = -24 * k, below = 10;
  const inside = (v: number, centre: number, size: number) => (square ? Math.min(Math.max(v, centre - HALF + 3), centre + HALF - 3 - size * k) : v);
  const label = (text: string, x: number, y: number) => (
    <g transform={`translate(${inside(x - 4, CX, 114)},${inside(y, CY, 18)}) scale(${k})`}>
      <rect x="0" y="0" width="114" height="18" rx="4" fill={SCOPE} fillOpacity="0.92" stroke={stroke} strokeWidth="0.9" />
      <text x="6" y="12.5" fill={stroke} fontSize="10.5" fontFamily={MONO} fontWeight="700">{text}</text>
    </g>
  );
  return (
    <g style={{ pointerEvents: "none" }}>
      <polyline points={line(g.first)} fill="none" stroke={stroke} strokeWidth="2.4" strokeDasharray="6 4" />
      <polyline points={line(g.second)} fill="none" stroke={stroke} strokeWidth="2.4" strokeOpacity="0.65" strokeDasharray="4 4" />
      <circle cx={s1[0]} cy={s1[1]} r="4.5" fill={stroke} />
      <circle cx={e1[0]} cy={e1[1]} r="3.5" fill="#ffffff" stroke={stroke} strokeWidth="2" />
      <circle cx={s2[0]} cy={s2[1]} r="4.5" fill={stroke} opacity="0.8" />
      <circle cx={e2[0]} cy={e2[1]} r="3.5" fill="#ffffff" stroke={stroke} strokeWidth="2" />
      {label(`${c.callsign_1} · ${Math.round(c.alt1 / 1000)}k`, s1[0]!, s1[1]! + (firstAbove ? above : below))}
      {label(`${c.callsign_2} · ${Math.round(c.alt2 / 1000)}k`, s2[0]!, s2[1]! + (firstAbove ? below : above))}
      <g transform={`translate(${mid[0]},${mid[1]})`}>
        <circle r={isRef ? 13 : 10} fill={isRef ? "rgba(239,68,68,0.28)" : "rgba(34,197,94,0.22)"} stroke={stroke} strokeWidth="1.6" />
        <text y="4" textAnchor="middle" fill="#ffffff" fontSize="11" fontFamily={MONO} fontWeight="700">{isRef ? "×" : "✓"}</text>
      </g>
      <g transform={square ? `translate(${CX - 84 * k},${CY + HALF - 13 * k}) scale(${k})` : `translate(${mid[0]},${mid[1]})`}>
        <rect x="16" y="-10" width="136" height="20" rx="4" fill={SCOPE} fillOpacity="0.94" stroke={stroke} strokeWidth="0.9" />
        <text x="22" y="3.5" fill={stroke} fontSize="10.5" fontFamily={MONO} fontWeight="700">{tag}</text>
      </g>
    </g>
  );
}
