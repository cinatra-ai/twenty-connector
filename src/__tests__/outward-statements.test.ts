import { afterEach, describe, it, expect } from "vitest";

import { registerTwentyConnectorPrimitives } from "../mcp/module";
import { register } from "../register";
import { _resetTwentyDepsForTests } from "../deps";

// cinatra#4515: a registration states whether its tool acts outward on a
// person's behalf. `outward: {}` states that it does, `outward: "none"` that it
// does not (it only reads, or changes only this instance's own records), and no
// field states nothing. This test pins what every tool of this connector
// registers, so a new tool, or a changed statement, shows up here.
describe("what each Twenty tool states about acting outward (cinatra#4515)", () => {
  afterEach(() => {
    _resetTwentyDepsForTests();
  });

  function registeredConfigs(): Map<string, Record<string, unknown>> {
    const configs = new Map<string, Record<string, unknown>>();
    const server = {
      registerTool: (name: string, config: Record<string, unknown>) => {
        configs.set(name, config);
      },
    } as unknown as Parameters<typeof registerTwentyConnectorPrimitives>[0];
    registerTwentyConnectorPrimitives(server);
    return configs;
  }

  const UNSTATED = "(nothing stated)";
  function statement(config: Record<string, unknown>): unknown {
    return "outward" in config ? config.outward : UNSTATED;
  }

  it("states exactly: none on both tools", () => {
    const stated = Object.fromEntries(
      [...registeredConfigs()].map(([name, config]) => [name, statement(config)]),
    );
    expect(stated).toEqual({
      twenty_status: "none",
      twenty_instances_list: "none",
    });
  });

  it("states the exact text \"none\" on each tool, not another value", () => {
    const configs = registeredConfigs();
    for (const name of ["twenty_status", "twenty_instances_list"]) {
      expect(configs.get(name)?.outward).toBe("none");
    }
  });

  it("registers no further tool through the server entry, so none can escape this pin", () => {
    const registered: string[] = [];
    const ctx = {
      capabilities: { registerProvider: () => {}, resolveProviders: () => [] },
      mcp: {
        registerTool: (definition: { name: string }) => {
          registered.push(definition.name);
        },
      },
    } as unknown as Parameters<typeof register>[0];
    register(ctx);
    expect(registered).toEqual([]);
  });
});
