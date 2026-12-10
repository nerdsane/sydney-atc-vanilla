import "server-only";
/**
 * Datadog DEN (hosted ClickHouse SharedEventStore at den.datadoghq.com) telemetry emitter.
 * Mirrors sweeps, System 1 Jev triage, System 2 controller runs, handoffs, and 4D clearances
 * into `sydney_atc_vanilla.otel_logs` using the same schema as Temper apps (`at`, `id`, `by`, `data`).
 */
import crypto from "crypto";

const DEN_URL = process.env.DEN_URL ?? "https://den.datadoghq.com";
const DEN_DATABASE = process.env.DEN_DATABASE ?? "sydney_atc_vanilla";
const DEN_TABLE = process.env.DEN_TABLE ?? "otel_logs";

export interface DenTelemetryEvent {
  by: string;
  kind: "sweep" | "s1_triage" | "s2_cycle" | "agent_event" | "clearance";
  [key: string]: unknown;
}

function denTimestamp(now = new Date()): string {
  // DateTime64(9, 'UTC') format: YYYY-MM-DD HH:MM:SS.mmm000000
  const iso = now.toISOString(); // 2026-12-09T22:50:00.123Z
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}000000`;
}

/**
 * Emits one or more structured telemetry rows to Datadog DEN via ClickHouse HTTP JSONEachRow.
 * Never throws: telemetry failures must never block or fail air-traffic control operations.
 */
export async function emitDenEvents(events: DenTelemetryEvent[]): Promise<boolean> {
  const apiKey = process.env.DD_API_KEY?.trim();
  if (!apiKey || events.length === 0) return false;

  const now = new Date();
  const at = denTimestamp(now);
  const ndjson = events
    .map((ev) => {
      const id = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
      return JSON.stringify({
        at,
        id,
        by: ev.by,
        data: JSON.stringify({
          service: "sydney-atc-vanilla",
          airport: "YSSY",
          ts: now.toISOString(),
          ...ev,
        }),
      });
    })
    .join("\n");

  try {
    const query = encodeURIComponent(`INSERT INTO ${DEN_DATABASE}.${DEN_TABLE} FORMAT JSONEachRow`);
    const res = await fetch(`${DEN_URL}/?query=${query}&async_insert=0`, {
      method: "POST",
      headers: {
        "DD-API-KEY": apiKey,
        "Content-Type": "application/x-ndjson",
      },
      body: ndjson,
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
    });
    if (!res.ok) {
      console.error(`DEN emit HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error("DEN emit failed:", e instanceof Error ? e.message : e);
    return false;
  }
}

export function emitDenEvent(event: DenTelemetryEvent): Promise<boolean> {
  return emitDenEvents([event]);
}
