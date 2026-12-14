# Minimal Harness

A single-tenant, self-hosted agent harness. The agent works through a computer, not a toolbox.

## Language

### Conversation

**Thread**:
One durable conversation between a user and the agent, identified by a thread ID. It survives a process crash.
_Avoid_: Session, conversation, chat

**Run**:
One execution of the agent on a thread, from a user prompt to the final answer or a failure.
_Avoid_: Turn, invocation, job

**Run State**:
Whether a thread has a run in progress: `running` (a harness process holds the thread now), `interrupted` (a process stopped during a run, and the run can continue) or `idle` (the last run ended, also when it failed or stopped at the limit). The harness derives it from a lock in Postgres and from the checkpoint. It does not store it.
_Avoid_: Status, thread status, run flag

**Resume**:
To continue an interrupted run from its last completed step. A resume is a run like any other: it has its own trace and the same model-call limit as the run that it continues.
_Avoid_: Restart, retry, recover

### Agent tools

**execute**:
The agent tool that runs a shell command in the sandbox. It is one of the two tools that the model sees.
_Avoid_: bash, shell tool, run

**eval**:
The agent tool that runs code that the model wrote in the code runtime. It is one of the two tools that the model sees.
_Avoid_: exec, code mode, interpreter tool

**Command**:
One shell command that the agent starts with execute.
_Avoid_: Process, job, task

**Background Command**:
A command that continues in the sandbox after execute returns.
_Avoid_: Async command, long command, detached process

**Yield Window**:
The fixed time that execute waits for a command to end. A command that still runs at the end of the window becomes a background command.
_Avoid_: Timeout, wait time, blocking limit

### Places where work happens

**Sandbox**:
The isolated computer that one thread owns for its full life. All commands of the thread run there.
_Avoid_: Container, environment, workspace

**Workspace**:
The one directory tree in the sandbox that holds the work of the thread. Commands start there, and it is the only part of the sandbox that eval code can read and write. A command in the same sandbox can defeat this limit, but a command can already reach every file of the sandbox.
_Avoid_: Working directory, project folder, shared volume

**Code Runtime**:
The isolated place where eval code runs. It is not the sandbox, and it can reach the outside world only through the tool gateway.
_Avoid_: Interpreter, isolate, VM

**Tool Gateway**:
The trusted component between the code runtime and the external tool servers. It owns the credentials and makes all external tool calls.
_Avoid_: Proxy, MCP client, tool router

**Gateway Tool**:
A function of an external tool server that eval code can call through the tool gateway. The model does not see it as an agent tool.
_Avoid_: MCP tool, tool (alone), function

**Intent Record**:
The durable row that the harness writes before an execute call starts its command, or before an eval call starts its code. The tool result that the checkpoint saves is the result of the call. A call that has an intent record and no saved result was interrupted, and it does not run again.
_Avoid_: Call record, execution log, lock

**Call Record**:
The durable row that the tool gateway writes for each gateway tool call that may reach its tool server, before the request goes out. Its state is `started`, `succeeded` (the tool server answered with a result), `failed` (the tool server answered with an error), or `unknown` (any other end after the request went out). A call record that is `started` or `unknown` is a call that may have reached the tool server and had an effect. A call with no call record did not go out.
_Avoid_: Call log, audit row, intent record

### Records for graders

**Trajectory**
The events of one thread in the order in which the harness wrote them. The harness can only add events.

**Event**
One record in a trajectory. It has a kind, a source, and a start time. An event that takes time also has an end time.

**Action**
An execute or eval request that the harness saves with the intent record.

**Observation**
The result of an action. The tool call ID links the observation to the action.

**Task Summary**
The cost, times, token totals, and counts that the harness calculates from the trajectory.

**Final State**
The copy of the workspace and the file list that the export takes from the sandbox.
