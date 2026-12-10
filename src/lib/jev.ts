import "server-only";
import type { S1Verdict } from "./types";

const URL = "https://api.typesafe.ai/v1/systemone";
const MODEL = "jev-1.13.0";
/** Below this the top two answers are effectively tied. */
const MIN_LEAD = 150;

export interface Triage { verdict: S1Verdict; lead: number | null; note: string | null }

/** Asks Jev whether the agents should wake. Never throws: System 0 does not depend on it. */
export async function triage(state: string): Promise<Triage> {
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) return { verdict: "unavailable", lead: null, note: "TYPESAFE_API_KEY is not set" };
  try {
    const res = await fetch(URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
      body: JSON.stringify({
        state,
        model: MODEL,
        questions: {
          q0: {
            type: "choice",
            instructions: "Triage Sydney YSSY traffic: should autonomous System 2 controller agents wake up now?",
            criteria: {
              quiet: "Routine traffic: zero conflict pairs, zero emergencies, runways clear (keep S2 idle)",
              watch: "Elevated density or active runway/handoff traffic worth monitoring",
              escalate: "Actionable traffic: conflict pairs >= 1, emergency squawk, or active crossing-runway / handoff coordination needed",
            },
          },
        },
      }),
    });
    if (!res.ok) return { verdict: "unavailable", lead: null, note: `Jev answered HTTP ${res.status}` };
    const q0 = (await res.json())?.answers?.q0;
    const choice: unknown = q0?.choice ?? q0?.answer;
    if (choice !== "quiet" && choice !== "watch" && choice !== "escalate") {
      return { verdict: "unavailable", lead: null, note: "Jev gave no usable answer" };
    }
    const ranked = Object.values((q0.probabilities ?? {}) as Record<string, number>).sort((a, b) => b - a);
    const lead = Math.round(((ranked[0] ?? 0) - (ranked[1] ?? 0)) * 1000);
    if (lead < MIN_LEAD) return { verdict: "watch", lead, note: `Jev leaned ${choice} but too narrowly to act on` };
    return { verdict: choice, lead, note: null };
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    return { verdict: "unavailable", lead: null, note: timedOut ? "Jev timed out" : "Jev could not be reached" };
  }
}
