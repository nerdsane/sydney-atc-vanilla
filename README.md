# Sydney Kingsford Smith: four autonomous controllers

Four LLM controllers (Approach, Tower, Departure, Flow) work live ADS-B traffic at Sydney Airport (YSSY), whose runways 34L and 07/25 cross. It is a shadow exercise on public data: no aircraft hears them.

Next.js App Router, TypeScript, Neon Postgres, deployed on Vercel.

## How it works

| Tier | Where | What it does |
| --- | --- | --- |
| System 0 | `src/lib/system0.ts`, `src/lib/operations.ts` | Reads the feed every 15 s and rules on every action. Pure rules in the first file; locking and audit in the second. |
| System 1 | `src/lib/jev.ts` | Asks Jev every 40 s or so whether traffic needs the agents: quiet, watch or escalate. |
| System 2 | `src/lib/agents.ts` | Runs the four controllers at the same time. They propose; System 0 decides. |

`src/lib/tick.ts` drives all three. Vercel Cron calls it each minute and every open page calls it every 15 s. Each stage is claimed with one atomic update, so extra callers never make it run faster.

**Concurrency.** Every operation locks the one `sector_state` row, judges the request on current state, and commits the change with its audit row. Two database constraints back this up: the crossing runways can never both be occupied, and a flight can have only one active owner.

## Rules System 0 enforces

- 34L and 07/25 together hold at most one aircraft.
- A runway is released only when ADS-B shows the aircraft is off it. If Tower has not done so after three minutes, System 0 does, and logs it as `S0`.
- Tower takes arrivals only from Approach; Departure takes flights only from Tower, after the runway is clear.
- A vector must keep 5 nm or 1,000 ft from **every** live aircraft at all 21 steps from 0 to 300 s, and stay above 3,000 ft. An assigned level is judged at the steady rate that reaches it in five minutes.
- While an emergency is active, anything below priority 100 is refused. Only a live 7700, 7600 or 7500 squawk earns that priority.
- No clearances on positions more than 90 s old.

## API

| Route | Body |
| --- | --- |
| `GET /api/state` | |
| `POST /api/tick` | |
| `GET /api/cron/tick` | |
| `POST /api/agents/cycle` | Answers 429 within 40 s of the last cycle |
| `POST /api/runway/clear` | `callsign`, `runway` (`34L`, `07`), `operation` (`landing`, `takeoff`) |
| `POST /api/runway/vacate` | `callsign`, `runway` |
| `POST /api/handoffs` | `callsign`, `agent`, `action` (`accept`, `handoff_to_tower`, `handoff_to_departure`, `complete`) |
| `POST /api/clearances` | `callsign`, `agent`, optional `traffic`, `target_alt_ft`, `heading_deg`, `speed_kt` |

Approved requests answer 200, refused ones 409 with the reason. The write routes need no sign-in: they accept only callsigns in live traffic, answer to the same rules as the agents, are marked `api` in the audit log, and are capped at 30 a minute overall.

## Choices worth knowing

- The 48 nearest aircraft are the nearest **airborne** ones. About that many sit at Sydney's gates with transponders on, and would otherwise fill the list. Aircraft on the ground are kept separately for Tower.
- Runway bearings 335/155 and 065/245 are magnetic. The radar is true north, so the strips are drawn on their surveyed lines.
- The parallel runway 16L/34R is not modelled.
- `total_seen`, `airborne_count` and `emergency_seen` describe the latest sweep.

## Running it

Needs `DATABASE_URL`, `TYPESAFE_API_KEY` and `OPENAI_API_KEY` in `.env.local`. The tables are created on the first request.

```
npm install
npm run dev
```
