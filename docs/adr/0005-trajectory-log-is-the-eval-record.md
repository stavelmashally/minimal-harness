---
status: proposed
---

# An append-only trajectory log in Postgres is the record that graders read

An eval grader must examine what the agent did, what it saw, what it cost and how long it took. The OpenTelemetry trace cannot be that record:

- The batch exporter can lose the last spans at exit or after `kill -9`.
- Attribute length limits can cause incomplete messages.
- Content capture can be off. Only local Phoenix enables it by default.
- A trace backend can delete data under its retention policy.

The checkpoint cannot be that record either. It keeps the message state of the agent, not timing, cost, gateway calls or model-call retries, and context summarization replaces old messages.

We write a separate **trajectory**: one append-only event log for each thread, in Postgres, beside the intent records and the call records. Each event has a source (`user`, `agent`, `environment`, `harness`), timestamps, and full content with no length limit. Model calls carry token use and cost. The trajectory is the only source of truth for graders and for the cost and latency of a task. An export writes it as JSONL and as ATIF v1.8 (the Harbor trajectory format), so that other tools can read it.

The event model follows the OpenHands event stream (action and observation, linked by ID) and the ATIF step fields. The detailed design is in `docs/specs/trajectory-v1.md`. The research is in `docs/research/eval-trajectories.md`.

## Considered options

- **The OTel trace as the record, in a durable backend.** Rejected. The export can still lose spans, and the conventions are in development (v0.1.0). The record would follow changes to a specification that we do not control.
- **A vendor platform (Langfuse, Phoenix) as the record.** Rejected for now. It adds a service, and each platform has its own data model. ATIF export keeps this option open.
- **Inspect AI logs as the record.** Rejected for now. The harness would have to run inside Inspect through its agent bridge. ATIF export keeps this option open.
- **Files in the sandbox.** Rejected. The sandbox is destroyed at `end`, and the agent can change its files.

## Consequences

- Events are inserted and never changed or deleted. A crash loses only the event that was being written, the same rule as the intent records (ADR 0004).
- The trajectory recorder is in the path of each model call and tool call. A failure to write an event stops the run with an error. A trajectory with silent gaps is not a valid eval record.
- We own the schema and its versions. Each exported file carries `schema_version`.
- The OTel trace stays for live debugging. A trajectory run event holds the trace ID, so the two can be joined.
- Full content goes into Postgres. Known secret values are replaced before the write, but a command can still print a secret that the harness does not know.
