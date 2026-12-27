// Connector-owned dev-mode provisioning hook (cinatra-ai/cinatra#976, epic
// #978 wave W-D) — the Twenty block relocated VERBATIM-in-behavior from the
// host's `src/lib/dev-auto-setup.ts` behind the `cinatra.devSetup` manifest
// hook: wire the local docker Twenty stack (http://localhost:3300) into the
// host's external-MCP registry and auto-mint + attach a WORKING workspace
// API-key bearer (reuse-first, probe-then-rotate — never mint on a transient
// failure).
//
// Idempotent. Soft-fails (returns a status object) — never throws. SECRET
// BOUNDARY: the minted JWT is never logged; failure notes are fixed labels.
//
// HOST-HANDED KEY (cinatra#4098): a preview container carries no docker and no
// curl, so the docker probe fails and the docker mint cannot run. The install
// then mints the workspace key on the machine and hands it to the container in
// the env var this package declares in its manifest `cinatra.envOverrides`
// (`secrets:devApiKey`). The hook never reads the process environment itself:
// it reads the key through the host's env-override reader on the
// `@cinatra-ai/host:connector-config` capability. The handed key is used ONLY
// when the docker probe fails, and ONLY where the docker road would mint.
//
// THE REFUSED FIXTURE'S CONNECTION (cinatra#4112, cinatra#4137): when a boot
// refuses the development fixture account, the host makes the install's
// connections for the instance's first administrator. A Twenty connection an
// earlier boot made for the fixture account is handed to that administrator
// FIRST, before this hook reuses, mints or attaches anything: the hook asks the
// host's generic hand-over helper (`helpers.reownRefusedFixtureConnection`)
// for its server key and answers the helper's key check with the same REST probe
// the reuse step uses. An older host that does not offer the helper still
// hands the connection over itself before the hooks run, so then the hook
// does nothing here.
//
// THE CONNECTOR'S CUSTOM FIELDS (cinatra-ai/twenty-connector#83): the connector
// keeps list membership in a person's or company's `inLists` array and reads
// four more custom fields. Once the row has a working key, the hook creates
// any of them that the workspace lacks, through Twenty's own MCP metadata
// tools with that key (src/twenty-schema-provision.mjs, which reads every
// answer through the tool contract, src/twenty-tool-contract.mjs).
// Idempotent; a failure is logged with fixed words and never fails the hook.
//
// SDK imports are TYPE-ONLY (host-peer value-import ban); the host services
// resolve at call time through the capability port on the hook context.

import type {
  ExtensionDevSetupContext,
  ExtensionDevSetupStatus,
  HostExternalMcpRegistryService,
  NangoSystemSurface,
} from "@cinatra-ai/sdk-extensions";

import {
  buildSeedDevArgs,
  buildGenerateApiKeyArgs,
  parseTwentyApiKey,
  probeTwentyBearer,
} from "./twenty-keygen.mjs";
import { mcpToolSender, provisionConnectorFields } from "./twenty-schema-provision.mjs";
import { CONNECTOR_CUSTOM_FIELDS } from "./twenty-tool-contract.mjs";

/** This package's name — the key the host's env-override reader is asked for. */
export const TWENTY_PACKAGE_NAME = "@cinatra-ai/twenty-connector";

/** The settings/secrets key the manifest maps the host-handed env var onto. */
export const HANDED_API_KEY_SECRET = "devApiKey";

export const LOCAL_TWENTY = {
  containerName: "cinatra-twenty-1",
  serverUrl: "http://localhost:3300",
  mcpUrl: "http://localhost:3300/mcp",
  serverKey: "twenty-workspace",
} as const;

const TWENTY_DEV_API_KEY_NAME = "cinatra-dev-auto";

/** The answer of the key check the host's hand-over asks for. */
export type TwentyKeyCheck = "ok" | "unauthorized" | "unreachable";

/**
 * The host's generic hand-over of an install-made connection that the
 * development fixture account REFUSED on this boot owns (cinatra#4137). The
 * host resolves the refused fixture account and the first administrator it
 * adopted itself; the hook names only its own server key and how to check the
 * stored key. Self-declared and OPTIONAL: the connector compiles against the
 * PUBLISHED SDK, which may not carry this helper, so it is feature-detected.
 */
export type RefusedFixtureHandOver = (input: {
  serverId: string;
  checkKey: (input: { apiKey: string; serverUrl: string }) => Promise<TwentyKeyCheck>;
}) => Promise<string>;

type TwentyServer = Parameters<HostExternalMcpRegistryService["resolveBearer"]>[0];

export type TwentyDevSetupDeps = {
  registry: Pick<HostExternalMcpRegistryService, "resolveBearer" | "nangoProviderConfigKey"> & {
    getOrganizationServer: (serverKey: string) => Promise<TwentyServer | null>;
    devAttachTwentyBearer: (input: {
      instanceUrl: string;
      apiKey: string;
    }) => Promise<{ resolved: boolean; connectionId: string | null }>;
  };
  nango: Pick<NangoSystemSurface, "isNangoConfigured" | "ensureNangoIntegration" | "importNangoConnection" | "getNangoCredentials">;
  helpers: ExtensionDevSetupContext["helpers"];
  log: (message: string) => void;
  /**
   * A workspace API key the install minted on the machine and handed to this
   * instance (cinatra#4098). Used only when the docker probe fails. SECRET: it
   * is never logged and never placed in a status, a reason, a detail or a note.
   */
  handedApiKey?: string | null;
  /**
   * The host's hand-over of the refused fixture account's connection
   * (cinatra#4137), or undefined on an older host that hands it over itself.
   */
  handOverRefusedFixtureConnection?: RefusedFixtureHandOver;
};

export type TwentyBearerOutcome = {
  nangoConnectionId: string | null;
  // A reused (including indeterminate) or successfully attached bearer.
  working: boolean;
  minted: boolean;
  /** True when the host-handed key (not a docker mint) was attached. */
  handed?: boolean;
  note?: string;
};

type Workspace =
  | { kind: "local"; row: TwentyServer }
  | { kind: "none" | "other" | "unreadable" };

async function readWorkspace(registry: TwentyDevSetupDeps["registry"]): Promise<Workspace> {
  try {
    const row = await registry.getOrganizationServer(LOCAL_TWENTY.serverKey);
    if (!row) return { kind: "none" };
    return isLocalWorkspace(row.serverUrl) ? { kind: "local", row } : { kind: "other" };
  } catch {
    return { kind: "unreadable" };
  }
}

/** Resolution can yield control long enough for the organization to switch workspaces. */
async function localBearer(registry: TwentyDevSetupDeps["registry"]) {
  const before = await readWorkspace(registry);
  if (before.kind !== "local") return before;
  const apiKey = await registry.resolveBearer(before.row);
  const after = await readWorkspace(registry);
  return after.kind === "local" ? { kind: "local" as const, apiKey } : after;
}

/** Reuse first. Only a definite rejection or a missing connection permits a new key. */
export async function ensureTwentyBearerAttached(
  deps: TwentyDevSetupDeps,
  existing: TwentyServer | null,
  opts: { handedApiKey?: string | null } = {},
): Promise<TwentyBearerOutcome> {
  const expected = existing ? "local" : "none";
  const stopped = { nangoConnectionId: null, working: false, minted: false, note: "workspace-changed-or-unreadable" };
  const current = await readWorkspace(deps.registry);
  if (current.kind !== expected) return stopped;
  const prior = current.kind === "local" ? current.row.nangoConnectionId ?? null : null;
  const handed = handedKeyOf(opts.handedApiKey);

  const checkNango = () => {
    try {
      return deps.nango.isNangoConfigured();
    } catch {
      return null;
    }
  };
  const noNango = { nangoConnectionId: prior, working: false, minted: false, note: "nango-not-configured" };
  if (!checkNango()) return noNango;

  // With a prior connection, only a definite 401/403 permits rotation.
  if (prior) {
    try {
      const key = await localBearer(deps.registry);
      if (key.kind !== "local") return stopped;
      const bearer = key.apiKey;
      if (bearer) {
        const probe = await probeTwentyBearer({ baseUrl: LOCAL_TWENTY.serverUrl, apiKey: bearer });
        if (probe === "ok") {
          return { nangoConnectionId: prior, working: true, minted: false };
        }
        if (probe === "unreachable") {
          // Indeterminate (Twenty warming / 5xx / network) — keep the existing
          // key rather than minting a duplicate; it is almost certainly valid.
          return { nangoConnectionId: prior, working: true, minted: false, note: "probe-indeterminate (kept existing key)" };
        }
        // Recheck persistence after the probe before rotating the rejected key.
        if (!checkNango()) return noNango;
      } else {
        // resolve returned null — could be a TRANSIENT Nango error OR a
        // genuinely missing credential. With a prior connection present we must
        // NOT mint: that would create a duplicate Twenty key on a transient
        // blip. Keep the connection and report not-working (operator hinted).
        return {
          nangoConnectionId: prior,
          working: false,
          minted: false,
          note: "credential-unresolved (kept connection; not minting to avoid a duplicate)",
        };
      }
    } catch {
      // resolve threw (transient) → keep the connection; do NOT mint a duplicate.
      return {
        nangoConnectionId: prior,
        working: false,
        minted: false,
        note: "credential-resolve-error (kept connection)",
      };
    }
  }

  // The host writer seeds identity and grants and verifies the gated resolver.
  // Importing a raw Nango credential alone would leave the connector unable to use it.
  try {
    if (!deps.registry.nangoProviderConfigKey) {
      return { nangoConnectionId: prior, working: false, minted: false, note: "registry provider key unpublished (older host)" };
    }
    let apiKey = handed;
    if (!apiKey) {
      if ((await readWorkspace(deps.registry)).kind !== expected) return stopped;
      deps.helpers.dockerExecCapture(LOCAL_TWENTY.containerName, buildSeedDevArgs());
      if ((await readWorkspace(deps.registry)).kind !== expected) return stopped;
      const minted = deps.helpers.dockerExecCapture(
        LOCAL_TWENTY.containerName,
        buildGenerateApiKeyArgs({ keyName: TWENTY_DEV_API_KEY_NAME }),
      );
      // A failed command can still emit JWT-shaped noise.
      apiKey = minted.code === 0 ? parseTwentyApiKey(minted.out) : null;
      if (!apiKey) {
        return { nangoConnectionId: prior, working: false, minted: false, note: `mint-failed (exit ${minted.code})` };
      }
    }
    if ((await readWorkspace(deps.registry)).kind !== expected) return stopped;
    const attached = await deps.registry.devAttachTwentyBearer({ instanceUrl: LOCAL_TWENTY.serverUrl, apiKey });
    if (!attached.resolved || !attached.connectionId) {
      // The sanctioned save ran but the gated resolver still did not mint a
      // bearer (no dev actor/org, a live-probe reject, or an import failure).
      // Never claim a working credential — surface the honest not-working state.
      return {
        nangoConnectionId: attached.connectionId ?? prior,
        working: false,
        minted: false,
        note: "attach-unresolved",
      };
    }
    return handed
      ? { nangoConnectionId: attached.connectionId, working: true, minted: false, handed: true }
      : { nangoConnectionId: attached.connectionId, working: true, minted: true };
  } catch {
    // SECRET BOUNDARY: a thrown error could echo the minted JWT. Failure notes
    // are FIXED labels — never interpolate the raw thrown message.
    return {
      nangoConnectionId: prior,
      working: false,
      minted: false,
      note: "attach-failed",
    };
  }
}

/** A non-blank handed key, trimmed; null for anything else. */
function handedKeyOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// ---------------------------------------------------------------------------
// The refused fixture account's connection (cinatra#4112, cinatra#4137).
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Loopback, RFC-1918 private, or link-local (incl. the cloud metadata address). */
function isPrivateOrLinkLocalHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    h === "localhost" ||
    h === "::1" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^169\.254\./.test(h) ||
    h === "0.0.0.0" ||
    /^f[cd][0-9a-f]{2}:/.test(h) ||
    /^fe80:/.test(h)
  );
}

/** Drop trailing slashes with a linear scan (no backtracking pattern). */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--; // 47 = "/"
  return value.slice(0, end);
}

/** Whether a stored workspace is the local stack this hook sets up. */
function isLocalWorkspace(serverUrl: string): boolean {
  try {
    const url = new URL(serverUrl);
    if (!LOOPBACK_HOSTS.has(url.hostname)) return false;
    const local = new URL(LOCAL_TWENTY.mcpUrl);
    local.hostname = url.hostname;
    // Compare the original spelling. URL parsing can erase dot segments
    // and empty credentials or normalize other numeric loopback addresses.
    return withoutTrailingSlashes(serverUrl) === withoutTrailingSlashes(local.href);
  } catch {
    return false;
  }
}

/**
 * The REST base of the Twenty instance a row's MCP address points at, under the
 * rule the host's connect flow applies to an instance address: http only on a
 * loopback host, https otherwise, and never a private or link-local host. A
 * trailing slash and one trailing `/mcp` are dropped. Throws on an address the
 * rule refuses; the host's hand-over then answers "failed" and changes nothing.
 */
export function twentyRestBaseOf(serverUrl: string): string {
  const url = new URL(String(serverUrl ?? "").trim());
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("unsupported instance address");
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) throw new Error("unsupported instance address");
  if (!loopback && isPrivateOrLinkLocalHost(url.hostname)) throw new Error("unsupported instance address");
  const path = withoutTrailingSlashes(url.pathname).replace(/\/mcp$/i, "");
  return `${url.origin}${path}`;
}

/**
 * The key check the host's hand-over asks for: does Twenty still accept the
 * stored key? The same REST probe the reuse step makes (GET
 * <instance>/rest/companies?limit=1 with the key as the bearer): "ok" on a 2xx,
 * "unauthorized" on 401/403, "unreachable" on anything else. SECRET BOUNDARY:
 * the key goes into that one request and nowhere else.
 */
export async function checkTwentyKey(input: { apiKey: string; serverUrl: string }): Promise<TwentyKeyCheck> {
  return probeTwentyBearer({ baseUrl: twentyRestBaseOf(input.serverUrl), apiKey: input.apiKey });
}

/** What the hook logs for each hand-over outcome; an outcome that changes nothing logs nothing. */
const HAND_OVER_SAID: Readonly<Record<string, string>> = {
  reowned:
    "the refused fixture account's Twenty connection now belongs to the first administrator (same key)",
  cleared:
    "the refused fixture account's Twenty connection had no working key and was removed — " +
    "the Twenty hook attaches one fresh key for the first administrator",
  deferred:
    "the refused fixture account's Twenty connection is kept as it is for now: its key could not be " +
    "checked against Twenty, or the hand-over did not complete and was undone; a later boot hands it over",
  failed:
    "could not hand the refused fixture account's Twenty connection over on this boot — if Twenty " +
    "stays unconnected, disconnect and reconnect it on the Twenty setup page",
};

/**
 * Ask the host to hand the Twenty row's connection from the refused fixture
 * account to the first administrator (cinatra#4137), and log what happened.
 * Runs FIRST in the hook, before any probe, reuse, mint or attach. Returns the
 * host's outcome, or null on an older host without the helper (that host
 * hands the connection over itself before the hooks run). Never throws: a
 * throwing helper reads as "failed".
 */
export async function handOverRefusedFixtureConnection(
  deps: Pick<TwentyDevSetupDeps, "handOverRefusedFixtureConnection" | "log">,
): Promise<string | null> {
  const handOver = deps.handOverRefusedFixtureConnection;
  if (typeof handOver !== "function") return null;
  let outcome: string;
  try {
    outcome = await handOver({ serverId: LOCAL_TWENTY.serverKey, checkKey: checkTwentyKey });
  } catch {
    outcome = "failed";
  }
  const line = Object.prototype.hasOwnProperty.call(HAND_OVER_SAID, outcome) ? HAND_OVER_SAID[outcome] : undefined;
  if (line) {
    try {
      deps.log(line);
    } catch {
      // A throwing log sink never fails the hook.
    }
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// The connector's custom fields (cinatra-ai/twenty-connector#83).
// ---------------------------------------------------------------------------

/**
 * Create the custom fields the connector reads and writes that the workspace
 * lacks, with the row's own key: the key is read back through the host's gated
 * resolver (the road the connector's own calls take) and used for the MCP
 * metadata calls only. Returns a short note for the status detail; logs one
 * fixed line when a field is still missing. Never throws. SECRET BOUNDARY: the
 * key reaches the MCP request's Authorization header and nothing else.
 */
export async function provisionTwentyConnectorFields(
  deps: Pick<TwentyDevSetupDeps, "registry" | "log">,
): Promise<string> {
  const key = await localBearer(deps.registry).catch(() => null);
  if (key?.kind !== "local" || !key.apiKey) return "custom fields not checked (no resolvable key)";
  let note: string;
  let missing: string[];
  try {
    const outcome = await provisionConnectorFields({
      send: mcpToolSender({ mcpUrl: LOCAL_TWENTY.mcpUrl, apiKey: key.apiKey }),
    });
    missing = outcome.conflicts;
    note =
      missing.length === 0
        ? `custom fields: ${CONNECTOR_CUSTOM_FIELDS.length} present (${outcome.created.length} created)`
        : `custom fields incomplete: ${missing.join(", ")}`;
  } catch {
    // SECRET BOUNDARY: a fixed label — never the raw thrown message.
    missing = ["(unread)"];
    note = "custom fields not checked (metadata read failed)";
  }
  if (missing.length > 0) {
    try {
      deps.log(
        `${note} — CRM lists read no members until the person and company custom fields exist; ` +
          "the workspace key needs the data-model permission, and the next dev boot tries again.",
      );
    } catch {
      // A throwing log sink never fails the hook.
    }
  }
  return note;
}

/**
 * The Twenty auto-setup body (exported for tests; `runDevSetup` wraps it with
 * capability resolution).
 */
export async function autoSetupLocalTwenty(deps: TwentyDevSetupDeps): Promise<ExtensionDevSetupStatus> {
  // cinatra#4137: the refused fixture account's connection is handed to the
  // first administrator BEFORE anything below reuses, mints or attaches a key.
  await handOverRefusedFixtureConnection(deps);

  // The host-handed key applies ONLY when the docker probe fails (no docker in
  // the instance). With docker present the docker road runs unchanged and the
  // handed key is ignored.
  let handedApiKey: string | null = null;
  try {
    if (!deps.helpers.probeDockerContainer(LOCAL_TWENTY.containerName)) {
      handedApiKey = handedKeyOf(deps.handedApiKey);
      if (!handedApiKey) {
        return {
          status: "skipped",
          reason: `${LOCAL_TWENTY.containerName} not running (run docker compose --profile twenty up -d)`,
        };
      }
      // No docker and no curl here: the docker and curl probes are skipped; the
      // bearer probe and the host's attach road read Twenty themselves.
    } else if (!deps.helpers.probeHttp(`${LOCAL_TWENTY.serverUrl}/healthz`)) {
      return {
        status: "skipped",
        reason: `${LOCAL_TWENTY.serverUrl}/healthz not reachable yet (Twenty still booting)`,
      };
    }
  } catch {
    return { status: "error", reason: "dev-setup-probe-failed" };
  }

  const start = await readWorkspace(deps.registry);
  if (start.kind === "unreadable") return { status: "error", reason: "dev-setup-probe-failed" };

  const bearer: TwentyBearerOutcome = start.kind === "other"
    ? { working: false, minted: false, nangoConnectionId: null, note: "workspace-not-local" }
    : await ensureTwentyBearerAttached(deps, start.kind === "local" ? start.row : null, { handedApiKey });
  const fieldsNote = bearer.working ? await provisionTwentyConnectorFields(deps) : null;
  const final = await readWorkspace(deps.registry);
  if (final.kind === "other") {
    return { status: "skipped", reason: "The organization is connected to a workspace that is not the local one" };
  }
  if (!bearer.working) {
    const state = final.kind === "local"
      ? "The Twenty row has no working bearer"
      : final.kind === "none"
        ? "No Twenty row exists"
        : "No working Twenty bearer was attached";
    const reason = `${state} (${bearer.note ?? "unknown"})`;
    const hint = bearer.note === "nango-not-configured"
      ? "Nango is not configured. Run `cinatra setup nango` and retry."
      : "Retry once Twenty has finished booting.";
    try {
      deps.log(`${reason}. ${hint}`);
    } catch {
      // A throwing log sink never fails the hook.
    }
    if (final.kind !== "local") return { status: "skipped", reason };
  } else if (final.kind !== "local") {
    return {
      status: "skipped",
      reason: final.kind === "none" ? "No Twenty row exists" : "The Twenty row could not be read after the set-up",
    };
  }

  const bearerNote = bearer.minted
    ? "bearer auto-minted + attached"
    : bearer.handed
      ? "host-handed bearer attached"
      : bearer.working
      ? "bearer present"
      : `no working bearer (${bearer.note ?? "unknown"})`;

  return {
    status: start.kind === "none" ? "created" : "already-wired",
    siteUrl: LOCAL_TWENTY.serverUrl,
    detail: `${bearerNote}${fieldsNote ? `; ${fieldsNote}` : ""}`,
  };
}

// ---------------------------------------------------------------------------
// Capability resolution (structural narrowing; inlined id literals per the
// host-peer value-import ban).
// ---------------------------------------------------------------------------

function resolveImpl(ctx: ExtensionDevSetupContext, capability: string): unknown {
  return ctx.capabilities.resolveProviders(capability)[0]?.impl ?? null;
}

function isRegistryService(impl: unknown): impl is TwentyDevSetupDeps["registry"] {
  const c = impl as Partial<TwentyDevSetupDeps["registry"]> | null;
  return (
    !!c &&
    typeof c === "object" &&
    typeof c.getOrganizationServer === "function" &&
    typeof c.devAttachTwentyBearer === "function" &&
    typeof c.resolveBearer === "function"
  );
}

/** The host `connector-config` capability's additive env-override reader
 * (cinatra#982): returns this package's currently-set manifest env overrides,
 * keyed by their settings/secrets key. Narrowed structurally; an older host
 * without it yields no handed key. */
type ConnectorConfigEnvReader = { resolveEnvOverrides: (packageName: string) => unknown };

function isConnectorConfigEnvReader(impl: unknown): impl is ConnectorConfigEnvReader {
  const c = impl as Partial<ConnectorConfigEnvReader> | null;
  return !!c && typeof c === "object" && typeof c.resolveEnvOverrides === "function";
}

/** The host-handed key read through the host's env reader, or null (absent,
 * blank, an older host, or a throwing reader). Never logged. */
function readHandedApiKey(ctx: ExtensionDevSetupContext): string | null {
  try {
    const reader = resolveImpl(ctx, "@cinatra-ai/host:connector-config");
    if (!isConnectorConfigEnvReader(reader)) return null;
    const overrides = reader.resolveEnvOverrides(TWENTY_PACKAGE_NAME);
    if (!overrides || typeof overrides !== "object") return null;
    return handedKeyOf((overrides as Record<string, unknown>)[HANDED_API_KEY_SECRET]);
  } catch {
    return null;
  }
}

/** The host's hand-over helper when this host offers it (cinatra#4137), bound
 * to the helpers object so a helper written as a method keeps its receiver; an
 * older host without it, or a throwing read, yields undefined. */
function readHandOver(ctx: ExtensionDevSetupContext): RefusedFixtureHandOver | undefined {
  try {
    const helpers = ctx.helpers as { reownRefusedFixtureConnection?: unknown } | null | undefined;
    const helper = helpers?.reownRefusedFixtureConnection;
    return typeof helper === "function" ? (helper.bind(helpers) as RefusedFixtureHandOver) : undefined;
  } catch {
    return undefined;
  }
}

function isNangoSystemSurface(impl: unknown): impl is NangoSystemSurface {
  const c = impl as Partial<NangoSystemSurface> | null;
  return (
    !!c &&
    typeof c === "object" &&
    typeof c.isNangoConfigured === "function" &&
    typeof c.ensureNangoIntegration === "function" &&
    typeof c.importNangoConnection === "function" &&
    typeof c.getNangoCredentials === "function"
  );
}

/** The `cinatra.devSetup` entry point the host's dev-only shell invokes. */
export async function runDevSetup(ctx: ExtensionDevSetupContext): Promise<ExtensionDevSetupStatus> {
  // NEVER-THROW: capability resolution (ctx.capabilities.resolveProviders via
  // resolveImpl) runs outside autoSetupLocalTwenty's guards; a throwing host
  // resolver must degrade to a soft-fail status, honoring the docstring's
  // never-throws promise. Fixed reason label only (SECRET BOUNDARY).
  let registryImpl: unknown;
  let nangoImpl: unknown;
  try {
    registryImpl = resolveImpl(ctx, "@cinatra-ai/host:external-mcp-registry");
    nangoImpl = resolveImpl(ctx, "nango-system");
  } catch {
    return { status: "skipped", reason: "host capability resolution failed" };
  }
  if (!isRegistryService(registryImpl) || !isNangoSystemSurface(nangoImpl)) {
    return { status: "skipped", reason: "host services unresolved (external-mcp-registry / nango-system)" };
  }
  return autoSetupLocalTwenty({
    registry: registryImpl,
    nango: nangoImpl,
    helpers: ctx.helpers,
    log: ctx.log,
    handedApiKey: readHandedApiKey(ctx),
    handOverRefusedFixtureConnection: readHandOver(ctx),
  });
}
