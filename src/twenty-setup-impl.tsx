import "server-only";

// twenty-connector setup page implementation.
//
// User-facing connect surface for the Twenty CRM connector. Connecting a
// Twenty workspace is an ADMIN action: the pasted API key is
// held ONLY by the host connect action (deps.saveTwentyConnectionAction), which
// guards the URL, live-probes the key, imports it into the connection service
// (Nango), and writes the external-MCP workspace row. The connector never sees
// the key and reimplements no auth — it renders the form + the current state
// against the host deps slot (`getTwentyDeps()`).
//
// Transient connect/disconnect/error feedback (twenty-connector#51, epic
// cinatra-ai/cinatra#1107 S9): the host actions redirect back here with
// ?saved=1 / ?deleted=1 / ?error=<code>. The static code->message map lives in
// ./setup-flash and drives the canonical sdk-ui <SearchParamToast> island
// mounted below.
//
// Tabbed setup page (twenty-connector#57, epic cinatra-ai/cinatra#1101, the
// connector-setup-tabs rollout): per the extended connector setup-page design
// (design/specs/app-connectors.html §II), this connector now
// composes the shared `@cinatra-ai/sdk-ui` setup-page shell + Tabs primitive
// instead of hand-rolling `Main` + `PageHeader` + a bare Card:
//
//   • ConnectorSetupPage    — header + content in ONE centered Wide column
//     (max-w-3xl · 768px); `divider={false}` — the tab row owns the section
//     rule beneath the header.
//   • Tabs + TabsListRow    — the design-system underline tablist; TabsListRow
//     draws the etched paired-line section rule to the RIGHT of the last tab.
//   • ConnectorSetupColumns — the two-column Setup body (wider left = the
//     connect/update form; narrower 236px right = the Connection status
//     card).
//   • ConnectionStatusBadge — the shared connected/disconnected chip language
//     (§I connector cards + filter, §II setup-page status card).
//     It is drawn with the Check action by the client island
//     ./twenty-connection-status (its transient Checking state is client
//     state).
//
// Tab order: Setup first (each person has one connection of their own, and there is no
// other custom config tab), then the reserved Help tab LAST — read-only setup
// how-to, no form, no Save. No `tabs.tsx` is vendored into this extension; the
// primitive is imported straight from `@cinatra-ai/sdk-ui/tabs` (same
// no-copy contract every bundled-react connector setup page follows).
//
// Shared form primitives come from the host design module.

import { Suspense } from "react";
import { Unplug } from "lucide-react";

import { ConnectorSetupPage } from "@cinatra-ai/sdk-ui/connector-setup-page";
import { ConnectorSetupColumns } from "@cinatra-ai/sdk-ui/connector-setup-columns";
// The joined plug is the design system's first-party mark (the Connected
// badge's glyph); it ships from its own sdk-ui subpath, never re-drawn here.
import { PlugConnected } from "@cinatra-ai/sdk-ui/icons";
import { Tabs, TabsContent, TabsListRow, TabsTrigger } from "@cinatra-ai/sdk-ui/tabs";
import { SearchParamToast } from "@cinatra-ai/sdk-ui/search-param-toast";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Input,
  FieldGroup,
  Field,
  FieldLabel,
  FieldDescription,
} from "@cinatra-ai/design-primitives";
import { getTwentyDeps } from "./deps";
// Connector-local "use server" actions (cinatra#1097): the forms bind these
// compiler-minted references — never the deps-slot instances, which carry no
// server-reference metadata of their own (see ./actions for the full story).
import {
  saveTwentyConnectionAction,
  disconnectTwentyConnectionAction,
} from "./actions";
import { TWENTY_SETUP_FLASH_TOASTS } from "./setup-flash";
import { isTwentyWorkspaceConnected, readServerInUse, type SettledTwentyConnectionStatus } from "./connection-check";
import { TwentyConnectionStatus } from "./twenty-connection-status";

type SearchParams = Record<string, string | string[] | undefined>;

export async function TwentyConnectorSetupImpl(props?: {
  searchParams?: Promise<SearchParams>;
}) {
  void props; // outcome params are read client-side by <SearchParamToast>, not here.
  const deps = getTwentyDeps();
  const viewer = await deps.resolveViewerContext();
  const { server: row, severalShared } = await readServerInUse(deps);
  const connected = isTwentyWorkspaceConnected(row);
  // The form changes the person's own connection only. Another one can be in use.
  const ownUrl = row && row.userId === viewer.userId ? row.serverUrl.replace(/\/mcp$/i, "") : null;
  // The form and the badge start fresh for another organization or connection.
  const connectionKey = JSON.stringify([viewer.organizationId, row?.id, row?.nangoConnectionId]);
  const settledStatus: SettledTwentyConnectionStatus = connected ? "connected" : "disconnected";
  const instanceUrl = row ? row.serverUrl.replace(/\/mcp$/i, "") : null;
  const connectionServiceReady = deps.isConnectionServiceReady();
  const instanceIsPrivate = instanceUrl ? deps.isPrivateUrl(instanceUrl) : false;

  return (
    <ConnectorSetupPage
      title="Twenty CRM"
      description="Connect a Twenty CRM workspace so Cinatra agents can read its contacts, accounts, and lists."
      divider={false}
      className="flex flex-col gap-6 pb-8"
    >
      {/* Codes-only flash island (replaces the retired saved/deleted/error
          banner divs). The static code->message map lives in ./setup-flash;
          a crafted ?error=<text> is never toasted verbatim — see that
          module's header note. */}
      <Suspense fallback={null}>
        <SearchParamToast toasts={TWENTY_SETUP_FLASH_TOASTS} />
      </Suspense>

      <Tabs defaultValue="setup" className="w-full">
        <TabsListRow aria-label="Twenty CRM connector setup">
          <TabsTrigger value="setup">Setup</TabsTrigger>
          {/* Help is RESERVED and ALWAYS LAST. */}
          <TabsTrigger value="help">Help</TabsTrigger>
        </TabsListRow>

        {/* SETUP — the two-column body. Stays Wide. */}
        <TabsContent
          value="setup"
          forceMount
          className="mt-6 data-[state=inactive]:hidden"
        >
          <ConnectorSetupColumns
            key={connectionKey}
            conformanceId="connector-setup"
            state="ready"
            fields={
              !viewer.managesConnection ? (
                <p className="rounded-panel border border-dashed border-line bg-surface-muted px-5 py-5 text-sm text-muted-foreground">
                  {connected
                    ? `Connected to ${instanceUrl}. Only ${ownUrl ? "an administrator" : "the administrator who connected it"} can change this connection.`
                    : severalShared
                      ? "More than one Twenty workspace is shared with you, so none of them is used. Ask the people who shared them to share only one with you."
                      : "No Twenty workspace is connected yet. Ask an administrator to connect one on this page."}
                </p>
              ) : (
                <div className="flex flex-col gap-4">
                  {!connectionServiceReady ? (
                    <div className="rounded-control border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning">
                      The connection service is not configured yet, so the key
                      cannot be stored. An administrator must run
                      {" "}
                      <code className="font-mono">cinatra setup nango</code> first.
                    </div>
                  ) : null}
                  <form action={saveTwentyConnectionAction} className="grid gap-4">
                    <FieldGroup>
                      <Field>
                        <FieldLabel htmlFor="instanceUrl">Twenty instance URL</FieldLabel>
                        <Input
                          id="instanceUrl"
                          name="instanceUrl"
                          type="url"
                          placeholder="https://crm.example.com"
                          defaultValue={ownUrl ?? ""}
                          required
                        />
                        <FieldDescription>
                          The base URL of your Twenty instance (Cinatra derives the
                          REST and MCP endpoints from it).
                        </FieldDescription>
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="apiKey">Twenty API key</FieldLabel>
                        <Input
                          id="apiKey"
                          name="apiKey"
                          type="password"
                          placeholder={ownUrl ? "Enter a new key to replace the stored one" : "Paste your Twenty API key"}
                          autoComplete="off"
                          required
                        />
                        <FieldDescription>
                          Generate an API key in Twenty under Settings → APIs &amp;
                          Webhooks. Cinatra verifies the key against your instance
                          before saving it.
                        </FieldDescription>
                      </Field>
                    </FieldGroup>
                    {/* Actions side by side, never stacked (spec section II "One
                        connection"; the row never wraps): the
                        icon-led Connect (joined plug) beside the destructive
                        Disconnect (unplug), which stays disabled until this
                        person has a connection of their own. Disconnect only opens the host
                        AlertDialog; its red confirm, beside Cancel, alone
                        submits the disconnect action. The dialog content is
                        portaled out of this form, so its form is not nested
                        here and never posts the typed key. */}
                    <div className="flex flex-nowrap items-center gap-2.5">
                      <Button type="submit" disabled={!connectionServiceReady}>
                        <PlugConnected aria-hidden="true" />
                        {ownUrl ? "Update connection" : "Connect Twenty"}
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button type="button" variant="destructive" disabled={!ownUrl}>
                            <Unplug aria-hidden="true" />
                            Disconnect
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>Disconnect connection?</AlertDialogTitle>
                            <AlertDialogDescription>
                              Disconnect this connection? It will stop working
                              until you connect it again.
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <form action={disconnectTwentyConnectionAction}>
                            <AlertDialogFooter>
                              <AlertDialogCancel>Cancel</AlertDialogCancel>
                              <Button type="submit" variant="destructive">
                                <Unplug aria-hidden="true" />
                                Disconnect
                              </Button>
                            </AlertDialogFooter>
                          </form>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  </form>
                </div>
              )
            }
            aside={
              /* Connection status card (spec section II): heading over a divider,
                 the shared connected/disconnected badge language with the Check
                 action beneath it (the client island: pressing Check shows the
                 transient Checking badge until the probe re-reads the
                 workspace row), and (once connected) the current workspace
                 URL. When several are shared and none is used, it says so. No
                 key handling. */
              <div className="rounded-panel border border-line bg-surface p-4">
                <div className="border-b border-line pb-2.5 text-sm font-bold text-foreground">
                  Connection status
                </div>
                <div className="mt-3.5">
                  <TwentyConnectionStatus key={settledStatus} initialStatus={settledStatus} />
                </div>
                {connected ? (
                  <div className="mt-3 min-w-0">
                    <p className="truncate text-xs text-muted-foreground">{instanceUrl}</p>
                    {instanceIsPrivate ? (
                      <p className="mt-1 text-xs text-warning">
                        This instance URL is private — reachable by Cinatra
                        server-side, but not by external LLM providers.
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {severalShared && viewer.managesConnection ? (
                  <p className="mt-3 text-xs text-warning">
                    More than one Twenty workspace is shared with you, so none of
                    them is used. Connect your own, or ask the people who shared
                    them to share only one with you.
                  </p>
                ) : null}
              </div>
            }
          />
        </TabsContent>

        {/* HELP — reserved, always LAST, read-only (no form, no Save). Narrow. */}
        <TabsContent
          value="help"
          forceMount
          className="mt-6 flex max-w-xl flex-col gap-5 data-[state=inactive]:hidden"
        >
          <p className="text-sm leading-6 text-muted-foreground">
            Cinatra reads your Twenty CRM workspace's contacts, accounts, and
            lists through this connection so agents can look up, create, and
            update CRM records on your behalf. It does not read anything until
            a workspace is connected below.
          </p>
          <div>
            <h3 className="mb-1 text-sm font-semibold text-foreground">Prerequisite</h3>
            <p className="text-sm leading-6 text-muted-foreground">
              Generate an API key in your Twenty instance under Settings →
              APIs &amp; Webhooks. You will also need the instance's base URL
              (for example <code className="font-mono">https://crm.example.com</code>).
            </p>
          </div>
          <div>
            <h3 className="mb-1 text-sm font-semibold text-foreground">Connect your workspace</h3>
            <p className="text-sm leading-6 text-muted-foreground">
              On the Setup tab, an administrator pastes the instance URL and
              API key and saves. Cinatra verifies the key against the instance
              before storing it in the connection service — the key is never
              shown again after saving. Use Disconnect to remove your
              connection. Cinatra then uses the workspace that is shared with
              you, if there is exactly one.
            </p>
          </div>
        </TabsContent>
      </Tabs>
    </ConnectorSetupPage>
  );
}
