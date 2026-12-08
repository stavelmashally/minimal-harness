---
status: accepted
---

# Build the agent on LangChain Deep Agents and LangGraph

The harness must be durable, self-hosted and written in TypeScript. We build the agent with Deep Agents (`createDeepAgent`) on LangGraph, with the LangGraph Postgres checkpointer as the only state store. Deep Agents gives us a sandbox backend protocol that needs only a command-execution method, a QuickJS package on which we build the code runtime, and context summarization. LangGraph gives us checkpoints that let a thread continue after a process crash.

## Consequences

- We run Deep Agents as a library in our own process. We do not use LangGraph Agent Server or LangSmith.
- Deep Agents is in Beta, so we pin its version.
- LangGraph runs an interrupted step again on resume. ADR 0004 records how we prevent a second execution of tool calls.
