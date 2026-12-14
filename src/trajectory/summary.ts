import type { Event } from "./events.ts";

type Interval = [number, number];
function duration(intervals: Interval[]) {
  let end = 0,
    total = 0;
  for (const [a, b] of intervals.toSorted(([a], [b]) => a - b)) {
    total += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return total;
}

export function summarize(events: Event[]) {
  const first = events[0];
  if (first?.kind !== "thread_started") throw new Error("The trajectory has no thread start.");
  const working: Interval[] = [],
    setup: Interval[] = [],
    model: Interval[] = [];
  const execute: Interval[] = [],
    evaluation: Interval[] = [];
  const gateway: { interval: Interval; parent: Interval }[] = [];
  const actions = new Map<string, { interval: Interval; run: Interval; observed: boolean }>();
  const cost = { provider: 0, computed: 0, model_calls_without_cost: 0 };
  const tokens = { input: 0, output: 0, cached_input: 0, cache_write: 0, reasoning: 0 };
  const counts = {
    model_calls: 0,
    failed_model_calls: 0,
    execute: 0,
    eval: 0,
    gateway_calls: 0,
    interrupted_actions: 0,
    compactions: 0,
  };
  let run: Interval | undefined;
  let outcome: string | null = null;
  for (const event of events) {
    const start = event.started_at.getTime(),
      end = event.ended_at?.getTime() ?? start;
    if (run && event.kind !== "run_started" && event.kind !== "action_interrupted")
      run[1] = Math.max(run[1], end);
    switch (event.kind) {
      case "run_started":
        run = [start, start];
        working.push(run);
        outcome = null;
        break;
      case "run_ended":
        outcome = event.payload.outcome;
        break;
      case "sandbox_setup":
        setup.push([start, end]);
        break;
      case "action": {
        counts[event.payload.tool]++;
        const interval: Interval = [start, start];
        (event.payload.tool === "execute" ? execute : evaluation).push(interval);
        actions.set(event.tool_call_id!, { interval, run: run!, observed: false });
        break;
      }
      case "gateway_call": {
        counts.gateway_calls++;
        const parent = actions.get(event.tool_call_id!)?.interval;
        if (parent) gateway.push({ interval: [start, end], parent });
        break;
      }
      case "observation": {
        const action = actions.get(event.tool_call_id!);
        if (action) {
          action.interval[1] = end;
          action.observed = true;
        }
        break;
      }
      case "action_interrupted":
        counts.interrupted_actions++;
        break;
      case "compaction":
        counts.compactions++;
        break;
      case "model_call": {
        model.push([start, end]);
        counts.model_calls++;
        if (event.payload.status === "error") counts.failed_model_calls++;
        const charge = event.payload.cost;
        if (charge) cost[charge.source] += charge.usd;
        else cost.model_calls_without_cost++;
        const usage = event.payload.usage;
        if (usage) {
          tokens.input += usage.input_tokens;
          tokens.output += usage.output_tokens;
          tokens.cached_input += usage.cached_input_tokens;
          tokens.cache_write += usage.cache_write_tokens;
          tokens.reasoning += usage.reasoning_tokens;
        }
        break;
      }
    }
  }
  // After a kill the last durable event is the last known time in the run.
  for (const { interval, run, observed } of actions.values()) if (!observed) interval[1] = run[1];
  const work = duration(working);
  return {
    schema_version: first.payload.schema_version,
    thread_id: first.thread_id,
    task_id: first.payload.task_id ?? null,
    runs: working.length,
    last_outcome: outcome,
    latency_ms: {
      wall: Math.max(0, (working.at(-1)?.[1] ?? 0) - first.started_at.getTime()),
      working: work,
      setup: duration(setup),
      model: duration(model),
      execute: duration(execute),
      eval: duration(evaluation),
      gateway: duration(
        gateway.map(({ interval: [a, b], parent: [start, end] }) => [
          Math.max(a, start),
          Math.min(b, end),
        ]),
      ),
      harness: Math.max(0, work - duration([...setup, ...model, ...execute, ...evaluation])),
    },
    cost_usd: {
      ...cost,
      total: cost.model_calls_without_cost ? null : cost.provider + cost.computed,
    },
    tokens,
    counts,
  };
}
