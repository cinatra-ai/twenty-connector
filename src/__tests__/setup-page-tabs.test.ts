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

describe("the setup fields", () => {
  afterEach(() => {
    _resetTwentyDepsForTests();
    vi.unstubAllGlobals();
  });

  const columnsOf = async (viewer: { managesConnection: boolean; organizationId?: string }, getServerForCall: () => Promise<unknown>) => {
    vi.stubGlobal("React", React);
    registerTwentyConnector({
      resolveViewerContext: async () => ({ isAdmin: false, userId: "viewer", organizationId: "org", ...viewer }),
      getServerForCall,
      isConnectionServiceReady: () => true,
      isPrivateUrl: () => false,
    } as never);
    const page = await TwentyConnectorSetupImpl();
    const tabs = page.props.children.find((child) => child?.type === "tabs");
    return tabs.props.children.find((child) => child.props.value === "setup").props.children;
  };
  const savedBy = (userId: string) => async () => ({
    id: "row", userId, enabled: true, nangoConnectionId: "conn", serverUrl: "https://crm.example/mcp",
  });
  const none = async () => null;
  const several = async () => Promise.reject(Object.assign(new Error("several"), { severalSharedConnections: true }));
  /** Every element below this one, in order. */
  const below = (node: any): any[] =>
    Array.isArray(node) ? node.flatMap(below) : node?.props ? [node, ...below(node.props.children)] : [];

  it.each([
    ["a connected workspace", savedBy("somebody"), "Connected to https://crm.example. Only the administrator who connected it can change this connection."],
    ["a workspace that they connected while they could", savedBy("viewer"), "Connected to https://crm.example. Only an administrator can change this connection."],
    ["no workspace", none, "No Twenty workspace is connected yet. Ask an administrator to connect one on this page."],
    ["several shared workspaces", several, "More than one Twenty workspace is shared with you, so none of them is used. Ask the people who shared them to share only one with you."],
  ])("tells a person who cannot connect about %s", async (_name, server, text) => {
    const { fields } = (await columnsOf({ managesConnection: false }, server)).props;
    expect([fields.type, fields.props.children]).toEqual(["p", text]);
  });

  it.each([
    ["their own connection", savedBy("viewer"), "https://crm.example", "Update connection", false],
    ["the connection of somebody else", savedBy("somebody"), "", "Connect Twenty", true],
    ["no connection", none, "", "Connect Twenty", true],
    ["several shared ones", several, "", "Connect Twenty", true],
  ])("gives a person who can connect the form for their own connection, with %s in use", async (_name, server, address, label, endDisabled) => {
    const elements = below((await columnsOf({ managesConnection: true }, server)).props.fields);
    expect(elements.find((one) => one.props.name === "instanceUrl").props.defaultValue).toBe(address);
    expect(elements.find((one) => one.type === "button" && one.props.type === "submit").props.children).toContain(label);
    expect(elements.find((one) => one.type === "button" && one.props.variant === "destructive").props.disabled).toBe(endDisabled);
  });

  it("tells a person who can connect in the status card when several are shared and none is used", async () => {
    const cardText = async (managesConnection: boolean, server: () => Promise<unknown>) =>
      below((await columnsOf({ managesConnection }, server)).props.aside).flatMap((one) => one.props.children).filter((one) => typeof one === "string").join(" ").replace(/\s+/g, " ");
    const sentence = "More than one Twenty workspace is shared with you, so none of them is used. Connect your own, or ask the people who shared them to share only one with you.";
    expect(await cardText(true, several)).toContain(sentence);
    expect(await cardText(true, none)).not.toContain("More than one");
    expect(await cardText(false, several)).not.toContain("More than one");
  });

  it("starts the form fresh for another organization without a workspace, and for another connection", async () => {
    const keyFor = async (organizationId: string, server: () => Promise<unknown> = none) =>
      (await columnsOf({ managesConnection: true, organizationId }, server)).key;
    expect(await keyFor("one")).not.toBe(await keyFor("two"));
    expect(await keyFor("one")).not.toBe(await keyFor("one", savedBy("viewer")));
  });
});
