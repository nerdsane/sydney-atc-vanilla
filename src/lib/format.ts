import type { Phase } from "./types";

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Australia/Sydney", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
export const sydneyTime = (t: string | number) => clock.format(new Date(t));

export function ago(iso: string | null, now: number): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

export const feet = (n: number) => `${Math.round(n).toLocaleString("en-AU")} ft`;

export const PHASES: Record<Phase, string> = {
  approaching: "approaching",
  handoff_to_tower: "to Tower",
  on_runway_34l: "cleared 34L",
  on_runway_07: "cleared 07/25",
  handoff_to_departure: "to Departure",
  departing: "departing",
  completed: "completed",
};

export const ACTIONS: Record<string, string> = {
  accept: "Accept", propose_clearance: "Vector", handoff_to_tower: "Hand to Tower", handoff_to_departure: "Hand to Departure",
  complete: "Release", clear_landing: "Clear to land", clear_takeoff: "Clear for take-off", vacate_runway: "Release runway",
  set_priority: "Set priority", flow_directive: "Directive", declare_emergency: "Declare emergency", resolve_emergency: "Resolve emergency",
  close_flight: "Close", release_runway: "Release runway",
};
