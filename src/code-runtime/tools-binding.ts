import type { BindingTree, HostFunction } from "./code-runtime.ts";
import type { ToolGateway, ToolServerSummary } from "../tool-gateway/tool-gateway.ts";

const DESCRIBE_USAGE =
  'Call describe as tools.describe("<server>") or tools.describe("<server>", "<tool>").';

const describeBinding =
  (gateway: ToolGateway): HostFunction =>
  async (args, signal) => {
    const [server, given] = Array.isArray(args) ? args : [args];
    // Eval code that passes `undefined` sends `null`, since the arguments travel as JSON.
    const tool: unknown = given ?? undefined;
    if (typeof server !== "string" || (tool !== undefined && typeof tool !== "string")) {
      throw new Error(DESCRIBE_USAGE);
    }
    const tools = await gateway.describe(server, tool, signal);
    return tools.length === 0
      ? `The tool server "${server}" has no permitted tools.`
      : tools.map((description) => description.signature).join("\n\n");
  };

/**
 * The `tools` binding: `tools.<server>.<tool>(args)` for each tool on the allowlist, and
 * `tools.describe(server, tool?)`. The shape only tells the eval code what exists. The
 * gateway checks the allowlist and the arguments again on each call.
 */
export function toolsBinding(gateway: ToolGateway): BindingTree {
  const servers = Object.fromEntries(
    gateway
      .servers()
      .map((server) => [
        server.name,
        Object.fromEntries(
          server.tools.map((tool): [string, HostFunction] => [
            tool,
            (args, signal, context) => gateway.call(server.name, tool, args, context, signal),
          ]),
        ),
      ]),
  );
  return { ...servers, describe: describeBinding(gateway) };
}

/** The part of the system prompt about gateway tools. It names the servers and holds no signatures. */
export function toolServersPrompt(servers: readonly ToolServerSummary[]): string {
  if (servers.length === 0) return "";
  const list = servers.map((server) => `- ${server.name}: ${server.description}`).join("\n");
  return `Inside eval, \`tools\` calls external tool servers. The tool servers:
${list}
Call a tool as \`await tools.<server>.<tool>(args)\`. It returns the result or throws an error that you can catch. Before you use a tool, call \`await tools.describe("<server>")\` for the typed signatures of all its tools, or \`await tools.describe("<server>", "<tool>")\` for one. A tool that describe does not list does not exist. Calling it throws \`TypeError: not a function\`. A tool server can be down. Then the call throws, and you can go on with other work. The harness keeps the credentials. You never see them.`;
}
