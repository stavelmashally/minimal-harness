---
status: accepted
---

# The model sees two tools only: execute and eval

We give the model a computer, not a toolbox. The model sees exactly two tools: **execute**, which runs a shell command in the sandbox, and **eval**, which runs code that the model wrote in the code runtime. A general computer plus code lets the model compose its own operations, and it keeps tool definitions out of the context.

## Consequences

- The Deep Agents default tools (file tools, todo list, subagents) are hidden from the model or removed. Do not make them visible again without a change to this decision.
- The Deep Agents filesystem middleware stays in place, because Deep Agents does not permit its removal. Only its tools are hidden.
- A new ability for the agent is a program in the sandbox or a gateway tool. It is not a third agent tool. For example, the model follows a background command through execute and a helper program.
- The tool names are the built-in names `execute` and `eval`.
