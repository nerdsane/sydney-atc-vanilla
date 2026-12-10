import "server-only";
/**
 * System 2: four autonomous controllers built with Vercel AI SDK (`ToolLoopAgent`).
 *
 * System 0 already fetched and parsed the live Sydney ADS-B snapshot, which is handed
 * directly to each controller in its prompt. Each controller runs concurrently in its
 * own multi-step tool loop calling only ATC control actions against `operations.ts`,
 * receiving System 0's approved/refused ruling on every tool call and adapting in-loop.
 */
import { createOpenAI } from "@ai-sdk/openai";
import { stepCountIs, tool, ToolLoopAgent, type ToolSet } from "ai";
import { z } from "zod";
import { query } from "./db";
import { emitDenEvent } from "./den";
import {
  changeEmergency, clearRunway, logEvent, moveHandoff, proposeClearance, setPriority, vacateRunway, type Meta,
} from "./operations";
import { check4DSeparation, checkVacated, isEmergencySquawk, leftTerminal, tightestTraffic, toKinematics } from "./system0";
import { readActiveHandoffs, readSector } from "./state";
import { AGENT_ROLES, type AgentRole, type Flight, type Handoff, type Runway, type SectorState } from "./types";

const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL ?? "openai/gpt-4.1-mini";
const OPENAI_MODEL = process.env.OPENAI_MODEL ?? "gpt-4.1-mini";
const TIMEOUT_MS = 18_000;
const MAX_STEPS = 4;
const MAX_ACTIONS_PER_CYCLE = 5;

const ACTIONS: Record<AgentRole, readonly string[]> = {
  APP: ["accept", "propose_clearance", "handoff_to_tower"],
  TWR: ["accept", "clear_landing", "clear_takeoff", "vacate_runway", "handoff_to_departure"],
  DEP: ["accept", "propose_clearance", "complete"],
  FLOW: ["set_priority", "flow_directive", "declare_emergency", "resolve_emergency", "accept", "handoff_to_tower"],
};

const COMMON = `You are one of four autonomous controllers (APP, TWR, DEP, FLOW) working live ADS-B traffic at Sydney (SYD) as a shadow exercise; no aircraft hears you.
System 0 already fetched and parsed the live Sydney ADS-B picture for you in the input message. You only call ATC control action tools.
System 0 rules on every tool call immediately and returns approved or refused with an exact reason. If a tool call is refused, read the refusal and adjust or stop rather than repeating an unsafe command.
Runways 34L and 07/25 physically cross: together they hold at most one aircraft.
Distances are nm from SYD, altitudes ft, tracks degrees true, vertical speed fpm. Use callsigns exactly as given and only from the data.
Issue up to 5 tool calls total, then finish with one plain sentence under 25 words summarizing your sector now.`;

const PROMPTS: Record<AgentRole, string> = {
  APP: `You are Approach. You own inbound flights from 45 nm until Tower has them.
- accept: take an unowned inbound flight and assign its runway: 34L by default, 07 when its track suits an easterly final. Nearest first. Give target_alt_ft.
- propose_clearance: for a flight you own (including one accepted earlier in this turn), a vector: target_alt_ft, optionally heading_deg and speed_kt. It is checked every 15 s for 5 minutes against all traffic: 5 nm or 1,000 ft, and never below 3,000 ft. Pick a level at least 1,000 ft from what its limiting traffic will be at, and name that traffic in traffic_callsign. Propose one or two each cycle for flights above 3,000 ft.
- handoff_to_tower: for a flight you own within about 15 nm, with its runway.`,
  TWR: `You are Tower. You alone own runways 34L and 07/25.
- vacate_runway: release the runway when "can_vacate" is true. Do this first, then use the free runway.
- clear_landing: for a flight in "from_approach" within 10 nm and at or below 5,000 ft, when both runways are free. Nearest first. Only one clearance can succeed at a time.
- clear_takeoff: for a flight in "holding" when both runways are free and no arrival is within 4 nm.
- accept: take a flight from Approach that is not yet close enough to land.
- handoff_to_departure: for each flight in "airborne_departures"; they are already clear of the runway. Give these even when the runway is busy.`,
  DEP: `You are Departure. You own departures after Tower hands them over.
- accept: take every flight in "from_tower". Give target_alt_ft.
- propose_clearance: for a flight you own (including one accepted earlier in this turn), a climb: target_alt_ft above its altitude, optionally heading_deg and speed_kt. It is checked every 15 s for 5 minutes against all traffic: 5 nm or 1,000 ft, and never below 3,000 ft, so only for flights already above 3,000 ft. Name the limiting traffic in traffic_callsign. Propose one or two each cycle.
- complete: release a flight you own once "can_complete" is true.`,
  FLOW: `You are Flow and Emergency Coordinator. You watch the whole sector.
- flow_directive: one short instruction for the other controllers, in "reason", when conflicts, runway demand or sequence call for it. They read your latest directive next cycle. Use the most relevant callsign.
- set_priority: 0 to 99 for a managed flight, to reorder the sequence. The default is 50; change it only with cause. 100 or more only for a flight squawking an emergency.
- declare_emergency: a flight squawking 7700, 7600 or 7500. resolve_emergency: when it no longer does.
- accept and handoff_to_tower: only for a flight squawking an emergency.`,
};

const TOOL_DESCRIPTIONS: Record<string, string> = {
  accept: "Accept control of an eligible flight (APP: unowned inbound; TWR: from Approach; DEP: from Tower; FLOW: emergency squawk).",
  propose_clearance: "Submit a 4D separation vector/altitude clearance (checked every 15s for 5 min against all live traffic and 3,000 ft MSA floor).",
  handoff_to_tower: "Hand off an inbound arrival you own to Tower with an assigned runway (34L or 07).",
  clear_landing: "Clear an arrival on final onto crossing runway 34L or 07 (at most one aircraft across both crossing runways).",
  clear_takeoff: "Clear a holding departure onto crossing runway 34L or 07.",
  vacate_runway: "Release runway 34L or 07 once ADS-B confirms the aircraft is off the strip.",
  handoff_to_departure: "Hand off an airborne departure that is clear of the runways to Departure.",
  complete: "Release a departing flight once it has exited the Sydney terminal area.",
  set_priority: "Adjust sequencing priority (0-99 normal, >=100 emergency squawk only) for a managed flight.",
  declare_emergency: "Declare a sector emergency for a flight squawking 7700, 7600, or 7500.",
  resolve_emergency: "Resolve the active sector emergency once the squawk clears.",
  flow_directive: "Publish a concise coordination directive for the other three controllers.",
};

const actionInputSchema = z.object({
  callsign: z.string().describe("Exact live callsign from input data"),
  runway: z.enum(["34L", "07"]).nullable().optional().describe("Runway 34L or 07 when applicable"),
  traffic_callsign: z.string().nullable().optional().describe("Limiting traffic callsign for 4D clearance"),
  target_alt_ft: z.number().int().nullable().optional().describe("Target altitude in feet"),
  heading_deg: z.number().int().nullable().optional().describe("Assigned heading in degrees true"),
  speed_kt: z.number().int().nullable().optional().describe("Assigned speed in knots"),
  priority: z.number().int().nullable().optional().describe("Priority 0-200"),
  reason: z.string().describe("Plain ATC rationale under 18 words"),
});

type ActionInput = z.infer<typeof actionInputSchema>;

// ---------------------------------------------------------------- what each agent sees

const brief = (f: Flight) => ({
  cs: f.callsign, type: f.type, nm: Math.round(f.dist_nm * 10) / 10,
  bearing: Math.round((Math.atan2(f.x, f.y) * 180) / Math.PI + 360) % 360,
  alt: f.alt_ft, kt: Math.round(f.gs_kt), track: Math.round(f.track_deg), vs: f.vs_fpm,
  ...(isEmergencySquawk(f.squawk) ? { squawk: f.squawk } : {}),
});

interface Picture { sector: SectorState; handoffs: Handoff[]; directive: string | null; refusals: Record<string, string[]> }

function view(role: AgentRole, { sector, handoffs, directive, refusals }: Picture): { data: object; inspected: number } {
  const live = new Map(sector.flights.map((f) => [f.callsign, f]));
  const managed = new Set(handoffs.map((h) => h.callsign));
  const runways = {
    "34L": sector.rwy_34l_callsign ?? "free", "07/25": sector.rwy_07_callsign ?? "free",
    ...(sector.emergency_active ? { emergency: sector.emergency_callsign } : {}),
  };
  const shared = { runways, flow_directive: role === "FLOW" ? undefined : directive, your_recent_refusals: refusals[role] ?? [] };
  const owned = (filter: (h: Handoff) => boolean) => handoffs.filter(filter).map((h) => ({ h, f: live.get(h.callsign) }));
  const withTraffic = ({ h, f }: { h: Handoff; f?: Flight }) => {
    if (!f) return { cs: h.callsign, note: "not in the live picture" };
    const tight = tightestTraffic(toKinematics(f), f.callsign, sector.flights);
    return {
      ...brief(f), rwy: h.assigned_runway, target_alt: h.target_alt_ft, priority: h.priority,
      ...(tight ? { limiting_traffic: { ...brief(tight.flight), safe_if_unchanged: check4DSeparation(toKinematics(f), toKinematics(tight.flight)).clearance_safe } } : {}),
    };
  };

  if (role === "APP") {
    const mine = owned((h) => h.owner_agent === "APP" && h.phase === "approaching");
    const unowned = sector.flights.filter((f) => f.kind === "inbound" && f.dist_nm >= 5 && f.dist_nm <= 45 && !managed.has(f.callsign)).slice(0, 8);
    return { data: { ...shared, yours: mine.map(withTraffic), unowned_inbound: unowned.map(brief) }, inspected: mine.length + unowned.length };
  }
  if (role === "TWR") {
    const fromApp = owned((h) => h.phase === "handoff_to_tower").filter(({ f }) => f)
      .sort((a, b) => a.f!.dist_nm - b.f!.dist_nm).map(({ h, f }) => ({ ...brief(f!), rwy: h.assigned_runway, owner: h.owner_agent, priority: h.priority }));
    const holder = owned((h) => h.phase.startsWith("on_runway")).map(({ h, f }) => {
      const surface = sector.surface.find((s) => s.callsign === h.callsign) ?? null;
      const unseen = f || surface ? 0 : (Date.now() - new Date(h.updated_at).getTime()) / 1000;
      const ruling = checkVacated(h.kind, h.callsign, h.phase === "on_runway_34l" ? "34L" : "07", f ?? null, surface, unseen);
      return { cs: h.callsign, runway: h.assigned_runway, kind: h.kind, can_vacate: ruling.ok, why: ruling.reason };
    });
    const holding = sector.surface.filter((s) => s.near_runway && !s.landed && !managed.has(s.callsign) && s.squawk)
      .slice(0, 6).map((s) => ({ cs: s.callsign, type: s.type, runway: s.near_runway, on_runway: s.on_strip !== null, kt: s.gs_kt }));
    const airborne = sector.flights.filter((f) => f.kind === "outbound" && !leftTerminal(f) && !managed.has(f.callsign)).slice(0, 5);
    return {
      data: { ...shared, runway_holder: holder, from_approach: fromApp, holding, airborne_departures: airborne.map(brief) },
      inspected: holder.length + fromApp.length + holding.length + airborne.length,
    };
  }
  if (role === "DEP") {
    const waiting = owned((h) => h.phase === "handoff_to_departure");
    const mine = owned((h) => h.owner_agent === "DEP" && h.phase === "departing");
    return {
      data: {
        ...shared, from_tower: waiting.map(withTraffic),
        yours: mine.map((m) => ({ ...withTraffic(m), can_complete: !m.f || leftTerminal(m.f) })),
      },
      inspected: waiting.length + mine.length,
    };
  }
  return {
    data: {
      ...shared, airborne: sector.airborne_count, conflict_pairs: sector.conflict_pairs,
      closest_pairs: sector.conflicts.slice(0, 8).map((p) => ({ ...p, owners: [p.a, p.b].map((cs) => handoffs.find((h) => h.callsign === cs)?.owner_agent ?? "none") })),
      emergency_squawks: sector.flights.filter((f) => isEmergencySquawk(f.squawk)).map(brief),
      managed: handoffs.map((h) => ({ cs: h.callsign, phase: h.phase, owner: h.owner_agent, rwy: h.assigned_runway, priority: h.priority, nm: live.get(h.callsign)?.dist_nm ?? null })),
      inbound_unowned: sector.flights.filter((f) => f.kind === "inbound" && !managed.has(f.callsign)).length,
    },
    inspected: sector.flights.length,
  };
}

// ---------------------------------------------------------------- Vercel AI SDK ToolLoopAgent

function getLanguageModel() {
  const openrouterKey = process.env.OPENROUTER_API_KEY?.trim();
  if (openrouterKey) {
    const openrouter = createOpenAI({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: openrouterKey,
      headers: {
        "HTTP-Referer": "https://sydney-atc-vanilla.vercel.app",
        "X-Title": "Sydney ATC Vanilla",
      },
    });
    return openrouter.chat(OPENROUTER_MODEL);
  }
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    const openai = createOpenAI({ apiKey: openaiKey });
    return openai.chat(OPENAI_MODEL);
  }
  throw new Error("Neither OPENROUTER_API_KEY nor OPENAI_API_KEY is set");
}

async function executeAction(
  role: AgentRole,
  action: string,
  input: ActionInput,
  base: Meta,
): Promise<{ outcome: "approved" | "refused" | "issued"; reason: string }> {
  const meta = { ...base, note: input.reason.slice(0, 240) };
  const callsign = input.callsign.trim().toUpperCase();
  const runway: Runway | null = input.runway ?? null;
  const refuse = async (reason: string) => {
    await logEvent({ role, action, callsign, runway, outcome: "refused", reason, ...meta });
    return { outcome: "refused" as const, reason };
  };
  const inRange = (n: number | null | undefined, min: number, max: number) => n == null || (n >= min && n <= max);
  if (!inRange(input.target_alt_ft, 0, 45000) || !inRange(input.heading_deg, 0, 360) || !inRange(input.speed_kt, 100, 600)) {
    return refuse("altitude, heading or speed is outside what an aircraft can fly");
  }
  switch (action) {
    case "accept": case "handoff_to_tower": case "handoff_to_departure": case "complete":
      return await moveHandoff({ role, action, callsign, runway, target_alt_ft: input.target_alt_ft ?? null }, meta);
    case "propose_clearance":
      return await proposeClearance({
        role,
        callsign,
        traffic: input.traffic_callsign?.trim().toUpperCase() || null,
        target_alt_ft: input.target_alt_ft ?? null,
        heading_deg: input.heading_deg ?? null,
        speed_kt: input.speed_kt ?? null,
      }, meta);
    case "clear_landing": case "clear_takeoff":
      if (!runway) return refuse("no runway named");
      return await clearRunway({ role, callsign, runway, operation: action === "clear_landing" ? "landing" : "takeoff" }, meta);
    case "vacate_runway":
      if (!runway) return refuse("no runway named");
      return await vacateRunway({ role, callsign, runway }, meta);
    case "set_priority":
      if (input.priority == null || input.priority < 0 || input.priority > 200) return refuse("no priority between 0 and 200 given");
      return await setPriority({ role, callsign, priority: input.priority }, meta);
    case "declare_emergency": case "resolve_emergency":
      return await changeEmergency({ role, callsign, declare: action === "declare_emergency" }, meta);
    case "flow_directive":
      await logEvent({ role, action, callsign: callsign || null, outcome: "issued", reason: input.reason.slice(0, 240), ...base });
      return { outcome: "issued", reason: input.reason.slice(0, 240) };
    default:
      return refuse(`${role} has no action ${action}`);
  }
}

export interface AgentRun {
  role: AgentRole;
  ok: boolean;
  assessment: string;
  inspected: number;
  latency_ms: number;
  actions: { action: string; callsign: string; outcome: string }[];
}

function formatModelError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  // Never leak any portion of an API key from upstream provider messages.
  const statusMatch = raw.match(/\b(401|402|403|404|429|500|502|503|504)\b/);
  if (raw.toLowerCase().includes("invalid_api_key") || statusMatch?.[1] === "401") {
    return "model answered HTTP 401 (invalid_api_key)";
  }
  if (raw.toLowerCase().includes("timeout") || raw.toLowerCase().includes("abort")) {
    return `model did not answer within ${TIMEOUT_MS / 1000} s`;
  }
  if (statusMatch) return `model answered HTTP ${statusMatch[1]}`;
  return raw.replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 160);
}

async function runAgent(role: AgentRole, picture: Picture): Promise<AgentRun> {
  const { data, inspected } = view(role, picture);
  const started = Date.now();
  const actions: AgentRun["actions"] = [];

  try {
    const model = getLanguageModel();
    const tools: ToolSet = {};
    for (const actionName of ACTIONS[role]) {
      tools[actionName] = tool({
        description: TOOL_DESCRIPTIONS[actionName] ?? actionName,
        inputSchema: actionInputSchema,
        execute: async (input) => {
          if (actions.length >= MAX_ACTIONS_PER_CYCLE) {
            return { outcome: "refused", reason: "cycle action limit reached" };
          }
          const ruling = await executeAction(role, actionName, input, {
            source: "agent",
            latency_ms: Date.now() - started,
            flights_inspected: inspected,
          }).catch((err) => ({
            outcome: "refused" as const,
            reason: err instanceof Error ? err.message : "execution error",
          }));
          actions.push({ action: actionName, callsign: input.callsign.trim().toUpperCase(), outcome: ruling.outcome });
          return ruling;
        },
      });
    }

    const controllerAgent = new ToolLoopAgent({
      id: `sydney-atc-${role.toLowerCase()}`,
      model,
      instructions: `${COMMON}\n\n${PROMPTS[role]}`,
      tools,
      stopWhen: stepCountIs(MAX_STEPS),
      temperature: 0.2,
      maxOutputTokens: 700,
    });

    const result = await controllerAgent.generate({
      prompt: JSON.stringify(data),
      abortSignal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const latency_ms = Date.now() - started;
    const assessment = result.text.trim() || (
      actions.length > 0
        ? `Executed ${actions.length} ATC action(s): ${actions.map((a) => `${a.action} ${a.callsign} (${a.outcome})`).join(", ")}.`
        : "Monitoring live Sydney traffic; no new control action required."
    );
    const tokens_in = result.totalUsage?.inputTokens ?? result.usage?.inputTokens ?? 0;
    const tokens_out = result.totalUsage?.outputTokens ?? result.usage?.outputTokens ?? 0;

    await logEvent({
      role,
      action: "report",
      outcome: "monitoring",
      reason: assessment.slice(0, 300),
      latency_ms,
      flights_inspected: inspected,
      tokens_in,
      tokens_out,
      source: "agent",
    });
    return { role, ok: true, assessment, inspected, latency_ms, actions };
  } catch (e) {
    const latency_ms = Date.now() - started;
    const reason = formatModelError(e);
    await logEvent({ role, action: "report", outcome: "error", reason, latency_ms, flights_inspected: inspected, source: "agent" });
    return { role, ok: false, assessment: reason, inspected, latency_ms, actions };
  }
}

/** One cycle: all four ToolLoopAgent controllers think and act concurrently on the same picture. */
export async function runCycle(): Promise<AgentRun[]> {
  const [sector, handoffs, recent] = await Promise.all([
    readSector(),
    readActiveHandoffs(),
    query<{ agent_role: string; action: string; callsign: string | null; outcome: string; reason: string }>(
      `SELECT agent_role, action, callsign, outcome, reason FROM agent_events
       WHERE source = 'agent' AND created_at > now() - interval '4 minutes' AND (outcome = 'refused' OR action = 'flow_directive') ORDER BY id DESC LIMIT 40`),
  ]);
  const refusals: Picture["refusals"] = {};
  for (const e of recent) {
    if (e.outcome !== "refused") continue;
    const list = (refusals[e.agent_role] ??= []);
    if (list.length < 5) list.push(`${e.action} ${e.callsign ?? ""}: ${e.reason}`);
  }
  const directive = recent.find((e) => e.action === "flow_directive")?.reason ?? null;
  const picture = { sector, handoffs, directive, refusals };
  const runs = await Promise.all(AGENT_ROLES.map((role) => runAgent(role, picture)));
  const ok = runs.some((r) => r.ok);
  await query(
    `UPDATE sector_state SET s2_finished_at = clock_timestamp(), updated_at = now(), s2_runs = s2_runs + $1::int,
       last_s2_at = CASE WHEN $1::int = 1 THEN clock_timestamp() ELSE last_s2_at END WHERE id = 'syd'`, [ok ? 1 : 0]);
  await emitDenEvent({
    by: "s2.cycle",
    kind: "s2_cycle",
    ok,
    sdk: "vercel-ai-sdk-tool-loop-agent",
    agents_ok: runs.filter((r) => r.ok).length,
    total_actions: runs.reduce((n, r) => n + r.actions.length, 0),
    roles: runs.map((r) => ({ role: r.role, ok: r.ok, latency_ms: r.latency_ms, actions: r.actions.length })),
  });
  return runs;
}
