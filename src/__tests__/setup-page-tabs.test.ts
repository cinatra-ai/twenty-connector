// Regression pins for the tabbed setup page (twenty-connector#57, epic
// cinatra-ai/cinatra#1101 connector-setup-tabs rollout).
//
// Source checks cover the layout. The role cases stub the host UI.

import { afterEach, describe, it, expect, vi } from "vitest";
import * as React from "react";
import { registerTwentyConnector, _resetTwentyDepsForTests } from "../deps";
import { TwentyConnectorSetupImpl } from "../twenty-setup-impl";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Source text without block and line comments (a `//` after a colon, as in a URL, stays). */
const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const src = readFileSync(
  fileURLToPath(new URL("../twenty-setup-impl.tsx", import.meta.url)),
  "utf8",
);

// Collapse insignificant JSX whitespace so multi-line elements match as text.
const flat = src.replace(/\s+/g, " ");

// Pull the value= of every <TabsTrigger> in source order, the same order the
// rendered <TabsListRow> will emit them (JSX renders top-to-bottom).
function tabTriggerOrder(): string[] {
  const re = /<TabsTrigger\s+value="([^"]+)"/g;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) out.push(m[1]);
  return out;
}

function tabsContentBlock(value: string): string {
  const re = new RegExp(
    `<TabsContent\\s+value="${value}"[\\s\\S]*?(?=<TabsContent\\s+value="|</Tabs>)`,
  );
  const m = src.match(re);
  if (!m) throw new Error(`no TabsContent block found for value="${value}"`);
  return m[0];
}

describe("setup-page — uses the shared sdk-ui Tabs primitive, no vendored copy", () => {
  it("imports Tabs/TabsContent/TabsListRow/TabsTrigger from @cinatra-ai/sdk-ui/tabs", () => {
    expect(src).toContain(
      'import { Tabs, TabsContent, TabsListRow, TabsTrigger } from "@cinatra-ai/sdk-ui/tabs";',
    );
  });

  it("does not vendor its own tabs.tsx (boundary respected — no copied primitive)", () => {
    // No connector-local tabs module import (e.g. "./ui/tabs" or "./tabs").
    expect(src).not.toMatch(/from ["']\.\/(ui\/)?tabs["']/);
  });

  it("composes the shared ConnectorSetupPage/ConnectorSetupColumns/ConnectionStatusBadge shell (extended §II design)", () => {
    // Comments are stripped, so a commented-out import never passes a pin.
    const code = stripComments(src);
    expect(code).toContain(
      'import { ConnectorSetupPage } from "@cinatra-ai/sdk-ui/connector-setup-page";',
    );
    expect(code).toContain(
      'import { ConnectorSetupColumns } from "@cinatra-ai/sdk-ui/connector-setup-columns";',
    );
    // The shared badge is drawn by the status card's client island (its
    // transient Checking state is client state), which the page renders.
    expect(code).toContain(
      'import { TwentyConnectionStatus } from "./twenty-connection-status";',
    );
    expect(
      stripComments(readFileSync(fileURLToPath(new URL("../twenty-connection-status.tsx", import.meta.url)), "utf8")),
    ).toContain(
      'import { ConnectionStatusBadge, type ConnectionStatus } from "@cinatra-ai/sdk-ui/connection-status-badge";',
    );
    // Tabbed page — the tab row owns the section rule, not the header.
    expect(flat).toContain("divider={false}");
  });
});

describe("setup-page — tab presence and order (Help always LAST)", () => {
  it("declares exactly two tabs: setup, then help", () => {
    expect(tabTriggerOrder()).toEqual(["setup", "help"]);
  });

  it('the tablist row renders "Setup" then "Help", in that literal order', () => {
    const listRowMatch = src.match(/<TabsListRow[\s\S]*?<\/TabsListRow>/);
    expect(listRowMatch).not.toBeNull();
    const listRow = listRowMatch![0];
    const setupIdx = listRow.indexOf(">Setup<");
    const helpIdx = listRow.indexOf(">Help<");
    expect(setupIdx).toBeGreaterThan(-1);
    expect(helpIdx).toBeGreaterThan(-1);
    expect(setupIdx).toBeLessThan(helpIdx);
  });

  it("help is the single-connection connector's only custom tab, so it is also the LAST tab overall", () => {
    const order = tabTriggerOrder();
    expect(order[order.length - 1]).toBe("help");
  });
});

describe("setup-page — a11y tab semantics", () => {
  it("the tablist row carries an accessible label", () => {
    expect(src).toMatch(/<TabsListRow\s+aria-label="[^"]+"/);
  });

  it("Tabs declares a defaultValue so a selected tab is always determinate on load", () => {
    expect(src).toMatch(/<Tabs\s+defaultValue="setup"/);
  });

  it("every TabsContent is forceMount + data-state driven (keeps inactive panels in the DOM, hidden via [data-state=inactive], not unmounted) so tab switching is a state change, not a remount", () => {
    const contentBlocks = src.match(/<TabsContent[^>]*>/g) ?? [];
    expect(contentBlocks.length).toBe(2);
    for (const tag of contentBlocks) {
      expect(tag).toContain("forceMount");
      expect(tag).toContain("data-[state=inactive]:hidden");
    }
  });

  it("keyboard nav / roving focus / aria-selected are inherited from the shared Radix-backed Tabs primitive, not reimplemented here", () => {
    // No hand-rolled role="tab" / aria-selected / keydown handling in this
    // file — that semantics lives once in @cinatra-ai/sdk-ui/tabs.
    expect(src).not.toMatch(/role=["']tab["']/);
    expect(src).not.toMatch(/aria-selected/);
    expect(src).not.toMatch(/onKeyDown/);
  });
});

describe("setup-page — content mapping (each tab holds the right content, nothing bleeds across tabs)", () => {
  it('the "setup" tab holds the connect/update form + admin gate, inside ConnectorSetupColumns', () => {
    const block = tabsContentBlock("setup");
    expect(block).toContain("<ConnectorSetupColumns");
    expect(block).toContain("saveTwentyConnectionAction");
    expect(block).toContain("Twenty instance URL");
    expect(block).toContain("Twenty API key");
    expect(block).toContain("conformanceId=\"connector-setup\"");
    // The Connection status aside lives inside the same Setup tab (single
    // connection — no separate "Connections" tab per the one-connection
    // layout in app-connectors.html §II).
    expect(block).toContain("Connection status");
    expect(block).toContain("<TwentyConnectionStatus");
  });

  it('the "help" tab is read-only — no form, no Save, no server action bindings', () => {
    const block = tabsContentBlock("help");
    expect(block).not.toContain("<form");
    expect(block).not.toContain("saveTwentyConnectionAction");
    expect(block).not.toContain("disconnectTwentyConnectionAction");
    expect(block).not.toMatch(/>\s*Save\s*</);
  });

  it('the "help" tab carries the setup how-to prose (prerequisite + connect steps)', () => {
    const block = tabsContentBlock("help");
    expect(block).toContain("Prerequisite");
    expect(block).toContain("Connect your workspace");
    expect(block).toContain("APIs &amp; Webhooks");
    expect(block).toContain("One workspace for each organization");
  });

  it("the disconnect action stays scoped to the setup tab's status card, never appears in help", () => {
    const setupBlock = tabsContentBlock("setup");
    const helpBlock = tabsContentBlock("help");
    expect(setupBlock).toContain("disconnectTwentyConnectionAction");
    expect(helpBlock).not.toContain("disconnectTwentyConnectionAction");
  });
});

describe("setup-page — pre-existing behavior preserved across the restructure", () => {
  it("still surfaces the private-instance-URL advisory when connected", () => {
    expect(src).toContain("isPrivateUrl");
    expect(src).toContain("This instance URL is private");
  });

  it("still mounts the codes-only SearchParamToast flash island", () => {
    expect(src).toContain("TWENTY_SETUP_FLASH_TOASTS");
    expect(src).toContain("<SearchParamToast");
  });

  it("still gates the form on the connection service being ready", () => {
    expect(src).toContain("connectionServiceReady");
    expect(src).toContain("connection service is not configured");
  });
});

// Inspect the server component's elements without mounting host UI components.
vi.mock("@cinatra-ai/sdk-ui/connector-setup-page", () => ({ ConnectorSetupPage: "page" }));
vi.mock("@cinatra-ai/sdk-ui/connector-setup-columns", () => ({ ConnectorSetupColumns: "columns" }));
vi.mock("@cinatra-ai/sdk-ui/icons", () => ({ PlugConnected: "plug" }));
vi.mock("@cinatra-ai/sdk-ui/tabs", () => ({
  Tabs: "tabs", TabsContent: "content", TabsListRow: "row", TabsTrigger: "trigger",
}));
vi.mock("@cinatra-ai/sdk-ui/search-param-toast", () => ({ SearchParamToast: "toast" }));
vi.mock("../twenty-connection-status", () => ({ TwentyConnectionStatus: "status" }));
vi.mock("@cinatra-ai/design-primitives", () => ({
  AlertDialog: "dialog", AlertDialogCancel: "cancel", AlertDialogContent: "content",
  AlertDialogDescription: "description", AlertDialogFooter: "footer", AlertDialogHeader: "header",
  AlertDialogTitle: "title", AlertDialogTrigger: "trigger", Button: "button", Input: "input",
  FieldGroup: "group", Field: "field", FieldLabel: "label", FieldDescription: "description",
}));

describe("organization setup", () => {
  afterEach(() => {
    _resetTwentyDepsForTests();
    vi.unstubAllGlobals();
  });

  it.each([
    { role: "manager", managesOrganization: true, isAdmin: false, connected: true },
    { role: "manager without a workspace", managesOrganization: true, isAdmin: false, connected: false },
    { role: "member", managesOrganization: false, isAdmin: false, connected: true },
    { role: "platform administrator", managesOrganization: false, isAdmin: true, connected: true },
    { role: "member without a workspace", managesOrganization: false, isAdmin: false, connected: false },
  ])("shows the appropriate fields for a $role", async ({ managesOrganization, isAdmin, connected }) => {
    vi.stubGlobal("React", React);
    const row = connected
      ? { id: "org-row", enabled: true, nangoConnectionId: "conn", serverUrl: "https://org.example/mcp" }
      : null;
    const getOrganizationServer = vi.fn(async () => row);
    registerTwentyConnector({
      resolveViewerContext: async () => ({ managesOrganization, isAdmin, userId: "viewer", organizationId: "org" }),
      getOrganizationServer,
      getServerById: () => row,
      isConnectionServiceReady: () => true,
      isPrivateUrl: () => false,
    } as never);
    const page = await TwentyConnectorSetupImpl();
    const tabs = page.props.children.find((child) => child?.type === "tabs");
    const columns = tabs.props.children.find((child) => child.props.value === "setup").props.children;
    const fields = columns.props.fields;
    if (managesOrganization) {
      expect(fields.props.children).toContainEqual(expect.objectContaining({ type: "form" }));
    } else {
      expect(fields.type).toBe("p");
      expect(fields.props.children).toBe(connected
        ? "Connected to https://org.example. Only an administrator of your organization can change this connection."
        : "Your organization has no Twenty workspace connected yet. Ask an administrator of your organization to connect one on this page.");
    }
    expect(getOrganizationServer).toHaveBeenCalledWith("twenty-workspace");
    expect(columns.key).toBe(JSON.stringify(["org", row?.id, row?.nangoConnectionId]));
  });

  it("starts the form fresh for another organization without a workspace", async () => {
    vi.stubGlobal("React", React);
    const keyFor = async (organizationId: string) => {
      registerTwentyConnector({
        resolveViewerContext: async () => ({ managesOrganization: true, userId: "viewer", organizationId }),
        getOrganizationServer: async () => null,
        isConnectionServiceReady: () => true,
        isPrivateUrl: () => false,
      } as never);
      const page = await TwentyConnectorSetupImpl();
      const tabs = page.props.children.find((child) => child?.type === "tabs");
      return tabs.props.children.find((child) => child.props.value === "setup").props.children.key;
    };
    expect(await keyFor("one")).not.toBe(await keyFor("two"));
  });
});
