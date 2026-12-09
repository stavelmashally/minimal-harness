---
status: accepted
---

# Eval code runs in a code runtime in the harness, and reaches external tools only through the tool gateway

Eval code is written by the model, so it is not trusted, but it must call external tool servers that need credentials. We run eval code in an isolated JavaScript runtime in the harness process. Its only ways out are two bindings: `tools`, which calls gateway tools through the tool gateway, and `sandbox`, which reads and writes files in the workspace. The tool gateway owns the credentials, the allowlist, the argument validation and the record of each call.

## Considered Options

- **Run eval code in the sandbox.** Rejected. The sandbox has open network access and runs arbitrary commands, so credentials or a path to them would be in reach of the model.
- **Register each external tool as an agent tool.** Rejected. See ADR 0002.

## Consequences

- Credentials never enter the sandbox, the code runtime or the model context.
- The code runtime and the sandbox are different places. Data moves between them only as workspace files through the `sandbox` binding. Eval code cannot run commands.
- The `sandbox` binding refuses a path outside the workspace for eval code alone. A command that runs in the same sandbox at the same time can defeat the check, and gains nothing by it, because a command can already reach every file of the sandbox. The harness is protected in all cases.
- State in the code runtime lasts for one run only. Durable data belongs in the workspace.
- The tool gateway is a module behind a narrow interface, so that it can become a separate service later.
