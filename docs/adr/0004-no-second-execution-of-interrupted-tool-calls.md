---
status: accepted
---

# The harness never runs an interrupted execute or eval call again

Commands and gateway tool calls have side effects that the harness cannot undo or detect, for example `git push` or a sent message. When a run resumes after a crash, the checkpoint does not show if an unfinished tool call had an effect. We write an intent record before each execute or eval call. The tool result that the checkpoint saves when the call returns is the result record. On resume, an intent without a saved result gives the model an "interrupted, result unknown" error and not a second execution. For eval, the error lists the gateway tool calls that the code started, each with its state.

## Consequences

- Tool calls are at-most-once. The model, not the harness, decides if it is safe to do the work again, after it examines the sandbox.
- There are no automatic retries for execute or eval. Only model calls are tried again.
- Do not add a tool retry middleware. It would break this rule.
- Command state lives in the sandbox, so a background command that was in progress during the crash is still reachable after the resume.
