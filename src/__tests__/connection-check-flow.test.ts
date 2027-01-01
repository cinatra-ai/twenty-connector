// The Connection status card's Check flow (design/specs/app-connectors.html
// section II, "connection status - Check flow"):
//
//   "Pressing Check replaces the current badge with the indigo Checking...
//    badge - its icon spinning - until the probe resolves, then swaps to
//    Connected or Disconnected."
//
// The shared ConnectionStatusBadge already draws the transient "checking"
// chip (indigo tint, spinning loader); what this connector owns is the state
// that hands it that status while the probe runs. That state machine lives in
// the pure ../connection-check module and is exercised here at run time. The
// client island that wires it to the badge and the Check button imports
// host-provided modules this package's plain-node sandbox does not resolve, so
// its wiring is pinned against its authored source, like the sibling pins.

import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  runConnectionCheck,
  isTwentyWorkspaceConnected,
  type TwentyConnectionStatus,
} from "../connection-check";
import { checkTwentyConnectionAction } from "../actions";
import { registerTwentyConnector, _resetTwentyDepsForTests } from "../deps";
import type { TwentyConnectorHostDeps } from "../deps";

/** Source text without block and line comments (a `//` after a colon, as in a URL, stays). */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Check flow - the badge shows Checking while the probe runs", () => {
  it("swaps the badge to checking BEFORE the probe settles, then to the probe's answer", async () => {
    const seen: TwentyConnectionStatus[] = [];
    const probe = deferred<"connected" | "disconnected">();
    const run = runConnectionCheck("disconnected", () => probe.promise, (s) => seen.push(s));
    // The probe has not answered yet: the badge already reads Checking.
    expect(seen).toEqual(["checking"]);
    probe.resolve("connected");
    expect(await run).toBe("connected");
    expect(seen).toEqual(["checking", "connected"]);
  });

  it("a probe that reports disconnected swaps Checking to Disconnected", async () => {
    const seen: TwentyConnectionStatus[] = [];
    const out = await runConnectionCheck("connected", async () => "disconnected", (s) => seen.push(s));
    expect(out).toBe("disconnected");
    expect(seen).toEqual(["checking", "disconnected"]);
  });

  it("a failed probe restores the last known status (an error is not a Disconnected)", async () => {
    const seen: TwentyConnectionStatus[] = [];
    const out = await runConnectionCheck(
      "connected",
      async () => {
        throw new Error("network");
      },
      (s) => seen.push(s),
    );
    expect(out).toBeNull();
    expect(seen).toEqual(["checking", "connected"]);
  });

  it("an answer that is not a settled status restores the last known status", async () => {
    const seen: TwentyConnectionStatus[] = [];
    const out = await runConnectionCheck(
      "disconnected",
      async () => "checking" as unknown as "connected",
      (s) => seen.push(s),
    );
    expect(out).toBeNull();
    expect(seen).toEqual(["checking", "disconnected"]);
  });

  it("no second probe starts while one is in flight", async () => {
    const seen: TwentyConnectionStatus[] = [];
    let calls = 0;
    const out = await runConnectionCheck(
      "checking",
      async () => {
        calls += 1;
        return "connected";
      },
      (s) => seen.push(s),
    );
    expect(out).toBeNull();
    expect(calls).toBe(0);
    expect(seen).toEqual([]);
  });

  it("a second press while the first probe is pending starts no second probe", async () => {
    // The island threads its live status into each press; emulate that here.
    let status: TwentyConnectionStatus = "disconnected";
    const seen: TwentyConnectionStatus[] = [];
    const onStatus = (s: TwentyConnectionStatus) => {
      status = s;
      seen.push(s);
    };
    const first = deferred<"connected" | "disconnected">();
    let calls = 0;
    const probe = () => {
      calls += 1;
      return first.promise;
    };
    const run1 = runConnectionCheck(status, probe, onStatus);
    expect(status).toBe("checking");
    const run2 = runConnectionCheck(status, probe, onStatus);
    expect(await run2).toBeNull();
    expect(calls).toBe(1);
    first.resolve("connected");
    expect(await run1).toBe("connected");
    expect(calls).toBe(1);
    expect(seen).toEqual(["checking", "connected"]);
  });
});

describe("Check flow - the connected reading is the workspace row", () => {
  it("connected only when the row is enabled AND bound to a connection", () => {
    expect(isTwentyWorkspaceConnected(null)).toBe(false);
    expect(isTwentyWorkspaceConnected({ enabled: true, nangoConnectionId: null })).toBe(false);
    expect(isTwentyWorkspaceConnected({ enabled: false, nangoConnectionId: "c1" })).toBe(false);
    expect(isTwentyWorkspaceConnected({ enabled: true, nangoConnectionId: "c1" })).toBe(true);
  });
});

describe("Check flow - the probe server action", () => {
  beforeEach(() => {
    _resetTwentyDepsForTests();
  });

  function register(row: { enabled: boolean; nangoConnectionId: string | null } | null, log: string[]) {
    registerTwentyConnector({
      resolveViewerContext: async () => {
        log.push("viewer");
        return { managesConnection: false, organizationId: "o1", userId: "u1" };
      },
      getServerForCall: async () => {
        log.push("row");
        return row;
      },
    } as unknown as TwentyConnectorHostDeps);
  }

  it("re-reads the workspace row at call time and answers connected", async () => {
    const log: string[] = [];
    register({ enabled: true, nangoConnectionId: "c1" }, log);
    expect(await checkTwentyConnectionAction()).toBe("connected");
    expect(log).toEqual(["viewer", "row"]);
  });

  it("answers disconnected when several workspaces are shared and none is used, and passes every other error on", async () => {
    const answer = (error: Error) => {
      registerTwentyConnector({
        resolveViewerContext: async () => ({}),
        getServerForCall: async () => Promise.reject(error),
      } as unknown as TwentyConnectorHostDeps);
      return checkTwentyConnectionAction();
    };
    expect(await answer(Object.assign(new Error("several"), { severalSharedConnections: true }))).toBe("disconnected");
    await expect(answer(new Error("the database is away"))).rejects.toThrow("the database is away");
  });

  it("answers disconnected when the row is gone or unbound", async () => {
    register(null, []);
    expect(await checkTwentyConnectionAction()).toBe("disconnected");
    _resetTwentyDepsForTests();
    register({ enabled: true, nangoConnectionId: null }, []);
    expect(await checkTwentyConnectionAction()).toBe("disconnected");
  });

  it("fails loud when the host deps are not registered", async () => {
    let message = "";
    try {
      await checkTwentyConnectionAction();
    } catch (e) {
      message = String((e as Error).message);
    }
    expect(message).toMatch(/host runtime deps not registered/);
  });
});

describe("Check flow - the client island wires the state to the shared badge", () => {
  const island = readFileSync(
    fileURLToPath(new URL("../twenty-connection-status.tsx", import.meta.url)),
    "utf8",
  );
  // Comments are stripped, so a commented-out import or call never passes a pin.
  const code = stripComments(island);
  const flat = code.replace(/\s+/g, " ");

  it("is a client module", () => {
    expect(island.startsWith('"use client";')).toBe(true);
  });

  it("takes the badge, the Button and the probe from their shared homes (no local copy)", () => {
    expect(code).toContain('import { ConnectionStatusBadge, type ConnectionStatus } from "@cinatra-ai/sdk-ui/connection-status-badge";');
    expect(code).toContain('import { Button } from "@cinatra-ai/design-primitives";');
    expect(code).toContain('import { checkTwentyConnectionAction } from "./actions";');
    expect(code).toContain('import { runConnectionCheck } from "./connection-check";');
  });

  it("the badge renders the island's live status, which the Check press drives through runConnectionCheck", () => {
    expect(flat).toContain("const [status, setStatus] = React.useState<ConnectionStatus>(initialStatus);");
    expect(flat).toContain("<ConnectionStatusBadge status={status} />");
    expect(flat).toMatch(/runConnectionCheck\(status, checkTwentyConnectionAction, setStatus\)/);
    expect(flat).toMatch(/<Button type="button" variant="outline" className="w-full justify-center" onClick=\{onCheck\} disabled=\{status === "checking"\}>/);
  });
});

describe("Check flow - a server re-render with a new reading reaches the badge", () => {
  // The island copies initialStatus into its state once, at mount. A
  // same-route refresh after Connect or Disconnect re-renders the page with
  // the new reading but can keep the island mounted, so the page keys the
  // island by the settled status it hands it: a changed reading remounts the
  // island seeded with that reading (a stale in-flight probe then lands on
  // the unmounted island), while a refresh with the same reading keeps the
  // island, and a Check in flight, as they are. The island renders
  // host-provided modules this plain-node sandbox does not resolve, so this
  // wiring is pinned against the authored sources, comments stripped.
  const page = stripComments(
    readFileSync(fileURLToPath(new URL("../twenty-setup-impl.tsx", import.meta.url)), "utf8"),
  ).replace(/\s+/g, " ");
  const island = stripComments(
    readFileSync(fileURLToPath(new URL("../twenty-connection-status.tsx", import.meta.url)), "utf8"),
  ).replace(/\s+/g, " ");

  it("the page keys the island by the same settled status it seeds it with, read from the workspace row", () => {
    const m = page.match(/<TwentyConnectionStatus key=\{(\w+)\} initialStatus=\{(\w+)\} \/>/);
    expect(m === null).toBe(false);
    const [, key, initial] = m as RegExpMatchArray;
    expect(key).toBe(initial);
    expect(page).toContain(`const ${key}: SettledTwentyConnectionStatus = connected ? "connected" : "disconnected";`);
    expect(page).toContain("const connected = isTwentyWorkspaceConnected(row);");
  });

  it("the page renders the island once, so no unkeyed copy remains", () => {
    expect(page.match(/<TwentyConnectionStatus\b/g)?.length).toBe(1);
  });

  it("the island holds no effect that rewrites its status from the prop: the key is the one reset road", () => {
    expect(island).not.toMatch(/\buse(Layout|Insertion)?Effect\b/);
    expect(island.match(/setStatus\(/g) ?? []).toEqual([]);
    expect(island).toContain("runConnectionCheck(status, checkTwentyConnectionAction, setStatus)");
  });
});
