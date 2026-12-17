import "server-only";

import type { ExtensionMcpToolServer } from "@cinatra-ai/sdk-extensions";
import { z } from "zod";

import { twentyStatusHandler, twentyInstancesListHandler } from "./handlers";

const EmptySchema = z.object({});

// cinatra#4515: both tools state `outward: "none"`. Neither sends, publishes,
// creates or changes anything in Twenty or in any other outside system: both
// handlers are skeletons that return a fixed value and make no call
// (`twentyStatusHandler` and `twentyInstancesListHandler`, `./handlers.ts`).
// The statement lets the host tell "does not act outward" from "nothing
// stated". It is a statement, not a permission: the host still decides each
// tool by its own rules. A host older than SDK ABI 2.9.0 cannot read the value
// and holds the tool during an agent run. Spread from a constant so an SDK
// config type without the field still accepts it.
const NO_OUTWARD = { outward: "none" as const };

function jsonResult<T>(value: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as unknown as Record<string, unknown>,
  };
}

/**
 * Twenty provider MCP module. Registers two
 * provider-specific primitives parallel to the wordpress/drupal patterns.
 */
export function registerTwentyConnectorPrimitives(server: ExtensionMcpToolServer): void {
  server.registerTool(
    "twenty_status",
    {
      title: "twenty_status",
      description:
        "Report Twenty CRM connector health (instance reachability + bootstrap status). Parallel to wordpress_status / drupal_status.",
      inputSchema: EmptySchema,
      ...NO_OUTWARD,
    },
    async () => jsonResult(await twentyStatusHandler()),
  );

  server.registerTool(
    "twenty_instances_list",
    {
      title: "twenty_instances_list",
      description:
        "List configured Twenty CRM connector instances. Parallel to wordpress_instances_list / drupal_instances_list. Multiple instances are supported per cinatra's connector-instance surface.",
      inputSchema: EmptySchema,
      ...NO_OUTWARD,
    },
    async () => jsonResult(await twentyInstancesListHandler()),
  );
}

export function createTwentyConnectorModule() {
  return {
    registerCapabilities: registerTwentyConnectorPrimitives,
  };
}
