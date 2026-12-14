import type { Event } from "./events.ts";
import type { summarize } from "./summary.ts";

type Summary = ReturnType<typeof summarize>;
type Run = Extract<Event, { kind: "run_started" }>;
type Result = Extract<Event, { kind: "observation" | "action_interrupted" }>;

function stepsOf(events: Event[]) {
  const owners = new Map<string, string>();
  let latestModel: string | undefined;
  const results = new Map<string, Result>();
  const gateway = new Map<string, unknown[]>();
  for (const event of events) {
    if (event.kind === "model_call") latestModel = event.event_id;
    const id = event.tool_call_id;
    if (!id) continue;
    if (event.kind === "action" && latestModel) owners.set(id, latestModel);
    if (event.kind === "observation" || event.kind === "action_interrupted") results.set(id, event);
    if (event.kind === "gateway_call") {
      const calls = gateway.get(id) ?? [];
      calls.push({
        tool_call_id: id,
        ...event.payload,
        started_at: event.started_at,
        ended_at: event.ended_at,
      });
      gateway.set(id, calls);
    }
  }
  let model: string | undefined;
  const steps = [];
  let stepId = 0;
  for (const event of events) {
    const base = { step_id: stepId + 1, timestamp: event.started_at, source: event.source };
    const extra = { kind: event.kind, run_id: event.run_id };
    if (event.kind === "run_started") model = event.payload.model;
    if (event.kind === "user_message" || event.kind === "final_answer") {
      stepId++;
      steps.push({
        ...base,
        message: event.payload.text,
        extra,
        llm_call_count: event.kind === "final_answer" ? 0 : undefined,
      });
    }
    if (event.kind !== "model_call") continue;
    const { output, attempt, status, usage, cost, error } = event.payload;
    const tools = (output?.tool_calls ?? []).map((call, index) => ({
      tool_call_id: call.id ?? `${event.event_id}-${index}`,
      function_name: call.name,
      arguments: call.args,
    }));
    const executed = tools.filter((t) => owners.get(t.tool_call_id) === event.event_id);
    const observations = executed.flatMap(({ tool_call_id }) => {
      const result = results.get(tool_call_id);
      if (!result) return [];
      const content =
        result.kind === "action_interrupted"
          ? "Action interrupted. The result is unknown."
          : (result.payload.error ?? result.payload.output);
      return [
        { source_call_id: tool_call_id, content, extra: { kind: result.kind, ...result.payload } },
      ];
    });
    stepId++;
    steps.push({
      ...base,
      message: output?.text ?? error ?? "",
      llm_call_count: 1,
      model_name: model,
      reasoning_content: typeof output?.reasoning === "string" ? output.reasoning : undefined,
      tool_calls: tools.length ? tools : undefined,
      observation: observations.length ? { results: observations } : undefined,
      metrics: {
        prompt_tokens: usage?.input_tokens,
        completion_tokens: usage?.output_tokens,
        cached_tokens: usage?.cached_input_tokens,
        cost_usd: cost?.usd ?? null,
      },
      extra: {
        ...extra,
        status,
        attempt,
        error,
        gateway_calls: executed.flatMap((t) => gateway.get(t.tool_call_id) ?? []),
      },
    });
  }
  return steps;
}

function agent(run: Run | undefined) {
  return {
    name: "minimal-harness",
    version: run?.payload.harness_version ?? "unknown",
    model_name: run?.payload.model,
    tool_definitions: run?.payload.tool_definitions,
  };
}

// A continuation is a link to another document. Keep the aggregate independent of the chain.
export function atif(events: Event[], summary: Summary) {
  const runs = events.filter((e) => e.kind === "run_started");
  const steps = stepsOf(events);
  const base = { schema_version: "ATIF-v1.8", session_id: summary.thread_id };
  const segments =
    runs.length < 2
      ? []
      : runs.map((run, i) => {
          const steps = stepsOf(events.filter((e) => e.run_id === run.run_id));
          return {
            ...base,
            trajectory_id: run.run_id,
            agent: agent(run),
            steps: steps.length
              ? steps
              : [
                  {
                    step_id: 1,
                    source: "system",
                    message: "This run stopped before its first message.",
                  },
                ],
            continued_trajectory_ref: i + 1 < runs.length ? `${i + 2}.json` : undefined,
          };
        });
  const document = {
    ...base,
    agent: agent(runs[0]),
    steps: steps.length
      ? steps
      : [{ step_id: 1, source: "system", message: "The thread stopped before its first message." }],
    extra: {
      task_id: summary.task_id,
      runs: segments.map((run, i) => ({
        run_id: run.trajectory_id,
        path: `runs/${i + 1}.json`,
        continued_trajectory_ref: run.continued_trajectory_ref
          ? `runs/${run.continued_trajectory_ref}`
          : undefined,
      })),
    },
    final_metrics: {
      total_prompt_tokens: summary.tokens.input,
      total_completion_tokens: summary.tokens.output,
      total_cached_tokens: summary.tokens.cached_input,
      total_cost_usd: summary.cost_usd.total,
      total_steps: steps.length || 1,
      extra: summary,
    },
  };
  return { document, segments };
}
