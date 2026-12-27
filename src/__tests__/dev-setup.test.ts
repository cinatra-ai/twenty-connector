// Connector-owned dev-setup hook — Twenty bearer attach discipline
// (cinatra#976 relocation; the reuse-first / probe-then-rotate rules the host's
// dev-auto-setup enforced, now asserted against the hook's explicit deps):
//   - reuse on an "ok" probe; keep on an indeterminate probe (never mint)
//   - never mint on an unresolved credential with a prior connection
//   - mint + import + readback-verify only on a definite auth failure or a
//     first attach; the import lands under the registry's PUBLISHED provider key
//   - with no docker in the instance, a HOST-HANDED key (read through the
//     host's env reader) is attached on the same road where the docker road
//     would mint; reuse-first stays; with docker present the key is ignored
//
// SECRET BOUNDARY: assertions only check statuses/booleans — never a key value.

import { describe, expect, it, vi, beforeEach } from "vitest";

import {
  ensureTwentyBearerAttached,
  autoSetupLocalTwenty,
  runDevSetup,
  LOCAL_TWENTY,
  type TwentyDevSetupDeps,
} from "../dev-setup";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZXYifQ.c2lnbmF0dXJl";

type Fakes = {
  deps: TwentyDevSetupDeps;
  docker: ReturnType<typeof vi.fn>;
  resolveBearer: ReturnType<typeof vi.fn>;
  importNangoConnection: ReturnType<typeof vi.fn>;
  getNangoCredentials: ReturnType<typeof vi.fn>;
  devAttachTwentyBearer: ReturnType<typeof vi.fn>;
  upsertServer: ReturnType<typeof vi.fn>;
  getOrganizationServer: ReturnType<typeof vi.fn>;
};

function makeDeps(initial: Parameters<typeof ensureTwentyBearerAttached>[1] = null): Fakes {
  const docker = vi.fn(() => ({ code: 0, out: "" }));
  const resolveBearer = vi.fn(async () => null);
  const importNangoConnection = vi.fn(async () => null);
  const getNangoCredentials = vi.fn(async () => null);
  const getOrganizationServer = vi.fn(async () => initial);
  const devAttachTwentyBearer = vi.fn(async () => {
    getOrganizationServer.mockResolvedValue(EXISTING_ROW);
    return { resolved: true, connectionId: "twenty-workspace" };
  });
  const upsertServer = vi.fn();
  const deps = {
    registry: {
      getOrganizationServer,
      getServerById: () => null, // A legacy read must not supply the row.
      upsertServer,
      resolveBearer,
      nangoProviderConfigKey: "cinatra-external-mcp",
      devAttachTwentyBearer,
    },
    nango: {
      isNangoConfigured: vi.fn(() => true),
      ensureNangoIntegration: vi.fn(async () => null),
      importNangoConnection,
      getNangoCredentials,
    },
    helpers: {
      probeDockerContainer: vi.fn(() => true),
      probeHttp: vi.fn(() => true),
      probeHttpAnswered: vi.fn(() => true),
      probeHttpReachableWithRetry: vi.fn(async () => true),
      dockerExecCapture: docker,
      isLocalhostUrl: vi.fn(() => true),
      trimTrailingSlashes: (s: string) => s,
    },
    log: vi.fn(),
  } as unknown as TwentyDevSetupDeps;
  return { deps, docker, resolveBearer, importNangoConnection, getNangoCredentials, devAttachTwentyBearer, upsertServer, getOrganizationServer };
}

function stubProbeStatus(status: number) {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: status < 300, status }) as Response));
}

const EXISTING_ROW = {
  id: "owner-org-row", nangoConnectionId: "twenty-workspace", serverUrl: LOCAL_TWENTY.mcpUrl,
} as NonNullable<Parameters<typeof ensureTwentyBearerAttached>[1]>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ensureTwentyBearerAttached", () => {
  it("REUSE on an authenticating bearer — no mint, no import", async () => {
    const t = makeDeps(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce(JWT);
    stubProbeStatus(200);

    const r = await ensureTwentyBearerAttached(t.deps, EXISTING_ROW);

    expect(r).toMatchObject({ working: true, minted: false, nangoConnectionId: "twenty-workspace" });
    expect(t.docker).not.toHaveBeenCalled();
    expect(t.importNangoConnection).not.toHaveBeenCalled();
  });

  it("KEEP on an indeterminate probe (5xx) — never mint a duplicate on a blip", async () => {
    const t = makeDeps(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce(JWT);
    stubProbeStatus(503);

    const r = await ensureTwentyBearerAttached(t.deps, EXISTING_ROW);

    expect(r).toMatchObject({ working: true, minted: false });
    expect(r.note).toMatch(/probe-indeterminate/);
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("NO mint on an unresolved credential with a prior connection (transient Nango blip)", async () => {
    const t = makeDeps(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce(null);

    const r = await ensureTwentyBearerAttached(t.deps, EXISTING_ROW);

    expect(r).toMatchObject({ working: false, minted: false, nangoConnectionId: "twenty-workspace" });
    expect(r.note).toMatch(/credential-unresolved/);
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("FIRST WIRE (no prior): mints via docker exec then the SANCTIONED host attach seeds identity → a RESOLVED bearer in a single boot (cinatra#1238)", async () => {
    const t = makeDeps();
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" }) // seed
      .mockReturnValueOnce({ code: 0, out: `key: ${JWT}\n` }); // mint

    const r = await ensureTwentyBearerAttached(t.deps, null);

    expect(r).toMatchObject({ working: true, minted: true, nangoConnectionId: "twenty-workspace" });
    // Attached with the minted key against the local Twenty instance URL.
    expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({
      instanceUrl: LOCAL_TWENTY.serverUrl,
      apiKey: JWT,
    });
    // The connector no longer imports the raw Nango credential itself.
    expect(t.importNangoConnection).not.toHaveBeenCalled();
  });

  it("ROTATE on a definite 401 — mints and re-attaches through the sanctioned writer", async () => {
    const t = makeDeps(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce("stale-jwt");
    stubProbeStatus(401);
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" }) // seed
      .mockReturnValueOnce({ code: 0, out: `key: ${JWT}\n` }); // mint

    const r = await ensureTwentyBearerAttached(t.deps, EXISTING_ROW);

    expect(r).toMatchObject({ working: true, minted: true, nangoConnectionId: "twenty-workspace" });
    expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({ instanceUrl: LOCAL_TWENTY.serverUrl, apiKey: JWT });
  });

  it("ATTACH-UNRESOLVED: the sanctioned save ran but the gated resolver did not mint → honest not-working (no false positive)", async () => {
    const t = makeDeps();
    // no existing row → first attach path
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" })
      .mockReturnValueOnce({ code: 0, out: JWT });
    t.devAttachTwentyBearer.mockResolvedValueOnce({ resolved: false, connectionId: null });

    const r = await ensureTwentyBearerAttached(t.deps, null);

    expect(r).toMatchObject({ working: false, minted: false });
    expect(r.note).toBe("attach-unresolved");
  });

  it("UNPUBLISHED registry provider key (older host) → soft not-working, no docker exec", async () => {
    const t = makeDeps();
    (t.deps.registry as { nangoProviderConfigKey?: string }).nangoProviderConfigKey = undefined;

    const r = await ensureTwentyBearerAttached(t.deps, null);

    expect(r).toMatchObject({ working: false, minted: false });
    expect(r.note).toMatch(/provider key unpublished/);
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("SECRET BOUNDARY: a throwing dev-attach writer whose message echoes the JWT → fixed 'attach-failed' note, never the raw message", async () => {
    const t = makeDeps(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce("stale-jwt");
    stubProbeStatus(401);
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" }) // seed
      .mockReturnValueOnce({ code: 0, out: `key: ${JWT}\n` }); // mint
    // Simulate the host writer rethrowing its request payload (the minted JWT)
    // in the error message — the note must NOT carry it through.
    t.devAttachTwentyBearer.mockRejectedValueOnce(new Error(`nango 400 on payload {"apiKey":"${JWT}"}`));

    const r = await ensureTwentyBearerAttached(t.deps, EXISTING_ROW);

    expect(r).toMatchObject({ working: false, minted: false, nangoConnectionId: "twenty-workspace" });
    expect(r.note).toBe("attach-failed");
    expect(r.note ?? "").not.toContain(JWT);
  });

  it("MINT exit-code: a non-zero docker exec with JWT-shaped stdout is NOT trusted", async () => {
    const t = makeDeps();
    // No prior row → first-attach mint path.
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" }) // seed
      .mockReturnValueOnce({ code: 1, out: `key: ${JWT}\n` }); // mint failed but emitted JWT-shaped noise

    const r = await ensureTwentyBearerAttached(t.deps, null);

    expect(r).toMatchObject({ working: false, minted: false });
    expect(r.note).toMatch(/mint-failed \(exit 1\)/);
    expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
  });
});

describe("autoSetupLocalTwenty", () => {
  it("leaves row creation to the host attach", async () => {
    const t = makeDeps();
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" })
      .mockReturnValueOnce({ code: 0, out: JWT });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("created");
    expect(t.getOrganizationServer).toHaveBeenCalledWith("twenty-workspace");
    expect(t.upsertServer).not.toHaveBeenCalled();
  });

  it("container down → skipped with the compose profile hint", async () => {
    const t = makeDeps();
    (t.deps.helpers.probeDockerContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("skipped");
    if (r.status !== "skipped") throw new Error("expected skipped");
    expect(r.reason).toMatch(/--profile twenty/);
    expect(t.upsertServer).not.toHaveBeenCalled();
  });

  it("NEVER-THROW: a throwing host probe helper yields a soft-fail status, not a rejection", async () => {
    const t = makeDeps();
    (t.deps.helpers.probeDockerContainer as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error("docker daemon unreachable");
    });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("error");
    if (r.status !== "error") throw new Error("expected error");
    expect(r.reason).toBe("dev-setup-probe-failed");
    expect(t.upsertServer).not.toHaveBeenCalled();
  });

  it("NEVER-THROW: a throwing getOrganizationServer yields a soft-fail status, not a rejection", async () => {
    const t = makeDeps();
    t.getOrganizationServer.mockImplementationOnce(() => {
      throw new Error("registry read failed");
    });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("error");
    if (r.status !== "error") throw new Error("expected error");
    expect(r.reason).toBe("dev-setup-probe-failed");
  });
});

// ---------------------------------------------------------------------------
// HOST-HANDED KEY (cinatra#4098): a preview instance has no docker and no curl.
// The install mints the workspace key on the machine and hands it to the
// instance in the env var the manifest declares; the hook reads it through the
// host's env reader and attaches it where the docker road would mint.
// ---------------------------------------------------------------------------

const HANDED = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJoYW5kZWQifQ.aGFuZGVkLXNpZ25hdHVyZQ";
const HANDED_ENV_VAR = "CINATRA_EXT_CINATRA_HAI_STWENTY_HCONNECTOR__DEV_API_KEY";

/** No docker binary and no curl binary: both host probes answer false. */
function withoutDocker(t: Fakes, handedApiKey?: string | null): Fakes {
  (t.deps.helpers.probeDockerContainer as ReturnType<typeof vi.fn>).mockReturnValue(false);
  (t.deps.helpers.probeHttp as ReturnType<typeof vi.fn>).mockReturnValue(false);
  (t.deps as { handedApiKey?: string | null }).handedApiKey = handedApiKey;
  return t;
}

/** Every text the hook could surface: the status, the log lines, the row. */
function surfacedText(t: Fakes, result: unknown): string {
  const logged = (t.deps.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
  return [JSON.stringify(result), ...logged, JSON.stringify(t.upsertServer.mock.calls)].join("\n");
}

describe("host-handed key (no docker in the instance)", () => {
  it("reports a refused attach without creating a row", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.devAttachTwentyBearer.mockResolvedValueOnce({ resolved: false, connectionId: null });

    expect(await autoSetupLocalTwenty(t.deps)).toEqual({
      status: "skipped", reason: "No Twenty row exists (attach-unresolved)",
    });
    expect(t.deps.log).toHaveBeenCalledWith(expect.stringContaining("No Twenty row exists"));
    expect(t.upsertServer).not.toHaveBeenCalled();
  });

  // red-first-expect: to match object
  it("names the row that a partly completed attach left", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.devAttachTwentyBearer.mockImplementation(async () => {
      t.getOrganizationServer.mockResolvedValue(EXISTING_ROW);
      return { resolved: false, connectionId: "twenty-workspace" };
    });

    expect(await autoSetupLocalTwenty(t.deps)).toMatchObject({
      status: "created", detail: "no working bearer (attach-unresolved)",
    });
    expect(t.deps.log).toHaveBeenCalledWith(expect.stringContaining("The Twenty row has no working bearer"));
  });

  it("claims nothing about the row when it cannot be read after the attach", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.devAttachTwentyBearer.mockImplementation(async () => {
      t.getOrganizationServer.mockRejectedValue(new Error("unavailable"));
      return { resolved: false, connectionId: null };
    });

    expect(await autoSetupLocalTwenty(t.deps)).toEqual({
      status: "skipped", reason: "No working Twenty bearer was attached (attach-unresolved)",
    });
  });

  // red-first-expect: to match object
  it.each(["https://crm.example.com/mcp", "http://localhost:4400/mcp"])(
    "leaves a workspace that is not the local one alone (%s)", async (serverUrl) => {
      const t = makeDeps();
      t.getOrganizationServer.mockResolvedValue({ id: "owner-org-row", nangoConnectionId: "other", serverUrl } as never);

      expect(await autoSetupLocalTwenty(t.deps)).toMatchObject({ status: "skipped" });
      expect(t.resolveBearer).not.toHaveBeenCalled();
      expect(t.docker).not.toHaveBeenCalled();
      expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
    });

  it("NO DOCKER + HANDED KEY, first wire: attaches the handed key on the sanctioned road — no docker exec, no curl probe", async () => {
    const t = withoutDocker(makeDeps(), HANDED);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(t.devAttachTwentyBearer).toHaveBeenCalledTimes(1);
    expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({ instanceUrl: LOCAL_TWENTY.serverUrl, apiKey: HANDED });
    expect(t.docker).not.toHaveBeenCalled();
    expect(t.deps.helpers.probeHttp).not.toHaveBeenCalled();
    expect(r.status).toBe("created");
    if (r.status !== "created") throw new Error("expected created");
    expect(r.detail).toContain("host-handed bearer attached");
    expect(t.getOrganizationServer).toHaveBeenCalledWith("twenty-workspace");
    expect(t.upsertServer).not.toHaveBeenCalled();
  });

  it("NO DOCKER + HANDED KEY + an existing row whose bearer authenticates: REUSE — no attach, no duplicate", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.getOrganizationServer.mockResolvedValue(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce(JWT);
    stubProbeStatus(200);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("already-wired");
    if (r.status !== "already-wired") throw new Error("expected already-wired");
    expect(r.detail).toContain("bearer present");
    expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
    expect(t.docker).not.toHaveBeenCalled();
    expect(t.upsertServer).not.toHaveBeenCalled();
  });

  it("NO DOCKER + HANDED KEY + an existing row on an indeterminate probe: KEEP — no attach", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.getOrganizationServer.mockResolvedValue(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce(JWT);
    stubProbeStatus(503);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("already-wired");
    expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("NO DOCKER + HANDED KEY + an existing row on a definite 401: ROTATE with the handed key, never a docker mint", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.getOrganizationServer.mockResolvedValue(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce("stale-jwt");
    stubProbeStatus(401);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("already-wired");
    expect(t.devAttachTwentyBearer).toHaveBeenCalledTimes(1);
    expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({ instanceUrl: LOCAL_TWENTY.serverUrl, apiKey: HANDED });
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("a handed key never mints over an unresolved credential or without Nango (reuse-first rules hold)", async () => {
    const unresolved = makeDeps(EXISTING_ROW);
    unresolved.resolveBearer.mockResolvedValueOnce(null);
    const kept = await ensureTwentyBearerAttached(unresolved.deps, EXISTING_ROW, { handedApiKey: HANDED });
    expect(kept).toMatchObject({ working: false, minted: false, nangoConnectionId: "twenty-workspace" });
    expect(kept.note).toMatch(/credential-unresolved/);
    expect(unresolved.devAttachTwentyBearer).not.toHaveBeenCalled();

    const noNango = makeDeps();
    (noNango.deps.nango.isNangoConfigured as ReturnType<typeof vi.fn>).mockReturnValue(false);
    const r = await ensureTwentyBearerAttached(noNango.deps, null, { handedApiKey: HANDED });
    expect(r).toMatchObject({ working: false, minted: false, note: "nango-not-configured" });
    expect(noNango.devAttachTwentyBearer).not.toHaveBeenCalled();
  });

  it("NO DOCKER + NO HANDED KEY: skipped exactly as today", async () => {
    for (const handed of [undefined, null, "", "   "]) {
      const t = withoutDocker(makeDeps(), handed);

      const r = await autoSetupLocalTwenty(t.deps);

      expect(r.status).toBe("skipped");
      if (r.status !== "skipped") throw new Error("expected skipped");
      expect(r.reason).toBe(`${LOCAL_TWENTY.containerName} not running (run docker compose --profile twenty up -d)`);
      expect(t.upsertServer).not.toHaveBeenCalled();
      expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
      expect(t.docker).not.toHaveBeenCalled();
    }
  });

  it("SECRET BOUNDARY: the handed key reaches only the attach road — never a log line, a status or a returned field", async () => {
    const scenarios: Array<(t: Fakes) => void> = [
      () => {},
      (t) => t.devAttachTwentyBearer.mockResolvedValueOnce({ resolved: false, connectionId: null }),
      (t) => t.devAttachTwentyBearer.mockRejectedValueOnce(new Error(`nango 400 on payload {"apiKey":"${HANDED}"}`)),
      (t) => {
        t.getOrganizationServer.mockResolvedValue(EXISTING_ROW);
        t.resolveBearer.mockResolvedValueOnce("stale-jwt");
        stubProbeStatus(401);
      },
    ];
    for (const arrange of scenarios) {
      vi.unstubAllGlobals();
      const t = withoutDocker(makeDeps(), HANDED);
      arrange(t);

      const r = await autoSetupLocalTwenty(t.deps);
      // The returned outcome is read under the SAME arranged scenario (a failed
      // attach, a throwing writer, a rotation), not only on a clean attach.
      const direct = withoutDocker(makeDeps(), HANDED);
      arrange(direct);
      const outcome = await ensureTwentyBearerAttached(direct.deps, await direct.deps.registry.getOrganizationServer(LOCAL_TWENTY.serverKey), {
        handedApiKey: HANDED,
      });

      expect(t.devAttachTwentyBearer).toHaveBeenCalledWith(expect.objectContaining({ apiKey: HANDED }));
      expect(direct.devAttachTwentyBearer).toHaveBeenCalledWith(expect.objectContaining({ apiKey: HANDED }));
      expect(surfacedText(t, r)).not.toContain(HANDED);
      expect(JSON.stringify(outcome)).not.toContain(HANDED);
    }
  });

  it("DOCKER PRESENT: the handed key is ignored — the docker road mints and attaches its own key", async () => {
    const t = makeDeps();
    (t.deps as { handedApiKey?: string }).handedApiKey = HANDED;
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" }) // seed
      .mockReturnValueOnce({ code: 0, out: `key: ${JWT}\n` }); // mint

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("created");
    expect(t.docker).toHaveBeenCalledTimes(2);
    expect(t.devAttachTwentyBearer).toHaveBeenCalledTimes(1);
    expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({ instanceUrl: LOCAL_TWENTY.serverUrl, apiKey: JWT });
  });
});

describe("runDevSetup reads the handed key through the host's env reader", () => {
  function ctxFor(t: Fakes, connectorConfig: unknown) {
    const providers: Record<string, unknown> = {
      "@cinatra-ai/host:external-mcp-registry": t.deps.registry,
      "nango-system": t.deps.nango,
      "@cinatra-ai/host:connector-config": connectorConfig,
    };
    return {
      capabilities: {
        resolveProviders: vi.fn((capability: string) =>
          providers[capability] === undefined ? [] : [{ packageName: "@cinatra-ai/host", impl: providers[capability] }],
        ),
      },
      helpers: t.deps.helpers,
      log: t.deps.log,
    } as unknown as Parameters<typeof runDevSetup>[0];
  }

  it("asks the connector-config reader for THIS package's overrides and attaches its devApiKey when docker is unavailable", async () => {
    const t = withoutDocker(makeDeps());
    const resolveEnvOverrides = vi.fn(() => ({ devApiKey: HANDED }));

    const r = await runDevSetup(ctxFor(t, { read: vi.fn(), write: vi.fn(), resolveEnvOverrides }));

    expect(resolveEnvOverrides).toHaveBeenCalledWith("@cinatra-ai/twenty-connector");
    expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({ instanceUrl: LOCAL_TWENTY.serverUrl, apiKey: HANDED });
    expect(r.status).toBe("created");
    expect(surfacedText(t, r)).not.toContain(HANDED);
  });

  it("an older host (no reader), a throwing reader or a blank value → no handed key: skipped as today", async () => {
    const readers: unknown[] = [
      undefined,
      { read: vi.fn(), write: vi.fn() },
      { resolveEnvOverrides: vi.fn(() => { throw new Error("registry unavailable"); }) },
      { resolveEnvOverrides: vi.fn(() => ({ devApiKey: "   " })) },
      { resolveEnvOverrides: vi.fn(() => ({})) },
    ];
    for (const reader of readers) {
      const t = withoutDocker(makeDeps());

      const r = await runDevSetup(ctxFor(t, reader));

      expect(r.status).toBe("skipped");
      if (r.status !== "skipped") throw new Error("expected skipped");
      expect(r.reason).toMatch(/--profile twenty/);
      expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
    }
  });
});

describe("manifest: the host-handed key's env var", () => {
  it("declares exactly the namespaced env var mapped to secrets:devApiKey", async () => {
    const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL, encoding: "utf-8") => string }>("node:fs");
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as {
      name: string;
      cinatra: { envOverrides?: Record<string, string> };
    };
    expect(pkg.cinatra.envOverrides).toEqual({ [HANDED_ENV_VAR]: "secrets:devApiKey" });
    // The SDK's namespace rule (packages/sdk-extensions env-overrides.ts): drop
    // the scope sigil, uppercase alphanumerics, `-` -> `_H`, `/` -> `_S`, then
    // `CINATRA_EXT_<namespace>__<KEY>`.
    const namespace = pkg.name
      .replace(/^@/, "")
      .replace(/[^A-Za-z0-9]/g, (ch) => ({ "-": "_H", _: "_U", ".": "_D", "/": "_S" })[ch] ?? ch)
      .toUpperCase();
    expect(HANDED_ENV_VAR.startsWith(`CINATRA_EXT_${namespace}__`)).toBe(true);
    expect(HANDED_ENV_VAR).toMatch(/^[A-Z][A-Z0-9_]*$/);
  });
});

// ---------------------------------------------------------------------------
// THE CONNECTOR'S CUSTOM FIELDS (cinatra-ai/twenty-connector#83): once the row
// has a working key, the hook creates the custom fields the connector reads
// and writes that the workspace lacks, through Twenty's MCP metadata tools with
// the row's own key (read back through the host's gated resolver). The fake
// answers in Twenty's shapes: JSON text of the tool's value, bare lists for the
// metadata reads, the created field bare, `{ success: false, ... }` for a
// failure; every answer is read through the tool contract.
// ---------------------------------------------------------------------------

const PERSON_OBJECT = "00000000-0000-4000-8000-0000000000a1";
const COMPANY_OBJECT = "00000000-0000-4000-8000-0000000000b2";

type McpCall = { url: string; authorization: string | undefined; toolName: string; args: Record<string, unknown> };

/** A fetch that answers Twenty's MCP endpoint; `dataModel: false` = a key whose role lacks the data-model permission;
 *  `malformed: true` = a field list whose entry carries no id. */
function stubTwentyMcp(opts: { dataModel?: boolean; existing?: string[]; malformed?: boolean } = {}) {
  const calls: McpCall[] = [];
  const fields: Record<string, Array<{ id?: string; name: string; type: string; isActive: boolean }>> = {
    [PERSON_OBJECT]: [],
    [COMPANY_OBJECT]: [],
  };
  for (const name of opts.existing ?? []) {
    const [object, field] = name.split(".");
    fields[object === "person" ? PERSON_OBJECT : COMPANY_OBJECT].push({
      id: `fld-${object}-${field}`,
      name: field,
      type: field === "inLists" ? "ARRAY" : "TEXT",
      isActive: true,
    });
  }
  const fetchMock = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const body = JSON.parse(init.body) as { params: { arguments: { toolName: string; arguments: Record<string, unknown> } } };
    const { toolName, arguments: args } = body.params.arguments;
    calls.push({ url, authorization: init.headers.authorization, toolName, args });
    let value: unknown;
    if (opts.dataModel === false) value = { success: false, message: `Tool "${toolName}" not found`, error: "not found" };
    else if (toolName === "get_object_metadata")
      value = [{ id: PERSON_OBJECT, nameSingular: "person", labelSingular: "Person", labelPlural: "People" }, { id: COMPANY_OBJECT, nameSingular: "company", labelSingular: "Company", labelPlural: "Companies" }];
    else if (toolName === "get_field_metadata")
      value = opts.malformed ? [{ name: "inLists", type: "ARRAY" }] : [...fields[String(args.objectMetadataId)]];
    else if (toolName === "create_field_metadata") {
      const created = { id: `f-${String(args.name)}`, name: String(args.name), type: String(args.type), isActive: true };
      fields[String(args.objectMetadataId)].push(created);
      value = created;
    } else value = { success: false, message: "unknown", error: "unknown" };
    const envelope = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(value) }], isError: false } };
    return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify(envelope) } as unknown as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

/** A first wire whose minted key resolves through the host's gated resolver afterwards. */
function firstWireWithResolvableKey(): Fakes {
  const t = makeDeps();
  t.docker.mockReturnValueOnce({ code: 0, out: "" }).mockReturnValueOnce({ code: 0, out: JWT });
  t.resolveBearer.mockResolvedValue(JWT);
  return t;
}

describe("the connector's custom fields (twenty-connector#83)", () => {
  it("a working key: the hook creates the seven missing fields through the row's own key, after the row is wired", async () => {
    const t = firstWireWithResolvableKey();
    const twenty = stubTwentyMcp();

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("created");
    const creates = twenty.calls.filter((c) => c.toolName === "create_field_metadata").map((c) => `${c.args.objectMetadataId}.${c.args.name}`);
    expect(creates.sort()).toEqual(
      [
        `${PERSON_OBJECT}.cinatraObjectId`,
        `${PERSON_OBJECT}.apolloPersonId`,
        `${PERSON_OBJECT}.enrichmentStatus`,
        `${PERSON_OBJECT}.inLists`,
        `${COMPANY_OBJECT}.cinatraObjectId`,
        `${COMPANY_OBJECT}.apolloOrganizationId`,
        `${COMPANY_OBJECT}.inLists`,
      ].sort(),
    );
    expect(twenty.calls.every((c) => c.url === LOCAL_TWENTY.mcpUrl && c.authorization === `Bearer ${JWT}`)).toBe(true);
    expect(t.resolveBearer).toHaveBeenCalledWith(EXISTING_ROW);
    // The fields are made only once the row exists.
    expect(t.devAttachTwentyBearer.mock.invocationCallOrder[0]).toBeLessThan(twenty.fetchMock.mock.invocationCallOrder[0]);
    if (r.status !== "created") throw new Error("expected created");
    expect(r.detail).toContain("custom fields: 7 present (7 created)");
  });

  it("a workspace that already has the fields: no create, the detail says all seven are present", async () => {
    const t = firstWireWithResolvableKey();
    const twenty = stubTwentyMcp({
      existing: [
        "person.cinatraObjectId",
        "person.apolloPersonId",
        "person.enrichmentStatus",
        "person.inLists",
        "company.cinatraObjectId",
        "company.apolloOrganizationId",
        "company.inLists",
      ],
    });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(twenty.calls.some((c) => c.toolName === "create_field_metadata")).toBe(false);
    if (r.status !== "created") throw new Error("expected created");
    expect(r.detail).toContain("custom fields: 7 present (0 created)");
    expect(t.deps.log).not.toHaveBeenCalled();
  });

  it("no key attached: reports no row and skips field provisioning", async () => {
    const t = makeDeps();
    (t.deps.nango.isNangoConfigured as ReturnType<typeof vi.fn>).mockReturnValue(false);
    t.resolveBearer.mockResolvedValue(JWT);
    const twenty = stubTwentyMcp();

    const r = await autoSetupLocalTwenty(t.deps);

    expect(twenty.fetchMock).not.toHaveBeenCalled();
    expect(r).toMatchObject({ status: "skipped", reason: "No Twenty row exists (nango-not-configured)" });
    expect(t.deps.log).toHaveBeenCalledWith(expect.stringContaining("No Twenty row exists"));
    expect(t.upsertServer).not.toHaveBeenCalled();
  });

  it("a key without the data-model permission: one fixed hint is logged and the hook still wires the row", async () => {
    const t = firstWireWithResolvableKey();
    stubTwentyMcp({ dataModel: false });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("created");
    expect(t.upsertServer).not.toHaveBeenCalled();
    const lines = (t.deps.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^custom fields not checked \(metadata read failed\) — CRM lists read no members until/);
    if (r.status !== "created") throw new Error("expected created");
    expect(r.detail).toContain("custom fields not checked (metadata read failed)");
  });

  it("a malformed field list (an entry without its id): the contract refuses it, no field is created and the hook still wires the row", async () => {
    const t = firstWireWithResolvableKey();
    const twenty = stubTwentyMcp({ malformed: true });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("created");
    expect(twenty.calls.some((c) => c.toolName === "create_field_metadata")).toBe(false);
    if (r.status !== "created") throw new Error("expected created");
    expect(r.detail).toContain("custom fields not checked (metadata read failed)");
  });

  it("NEVER-THROW: a throwing resolver or an unreachable Twenty never fails the hook", async () => {
    const t = firstWireWithResolvableKey();
    t.resolveBearer.mockRejectedValue(new Error(`vault down ${JWT}`));
    const r1 = await autoSetupLocalTwenty(t.deps);
    expect(r1.status).toBe("created");
    if (r1.status !== "created") throw new Error("expected created");
    expect(r1.detail).toContain("custom fields not checked (no resolvable key)");

    const u = firstWireWithResolvableKey();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error(`connect ECONNREFUSED ${JWT}`);
    }));
    const r2 = await autoSetupLocalTwenty(u.deps);
    expect(r2.status).toBe("created");
    expect(surfacedText(u, r2)).not.toContain(JWT);
  });

  it("SECRET BOUNDARY: the row's key reaches the MCP Authorization header only — never a log line, the status or the row", async () => {
    const t = firstWireWithResolvableKey();
    const twenty = stubTwentyMcp({ dataModel: false });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(twenty.calls.length).toBeGreaterThan(0);
    expect(twenty.fetchMock.mock.calls.every((c) => !String((c[1] as { body: string }).body).includes(JWT))).toBe(true);
    expect(surfacedText(t, r)).not.toContain(JWT);
  });
});

const OTHER_WORKSPACE = "The organization is connected to a workspace that is not the local one";

describe("local Twenty workspace", () => {
  it.each([
    // red-first-pin: accepts http://localhost:3300/mcp
    ["accepts", "http://localhost:3300/mcp"],
    // red-first-pin: accepts http://127.0.0.1:3300/mcp
    ["accepts", "http://127.0.0.1:3300/mcp"],
    // red-first-pin: accepts http://[::1]:3300/mcp
    ["accepts", "http://[::1]:3300/mcp"],
    // red-first-pin: accepts http://localhost:3300/mcp/
    ["accepts", "http://localhost:3300/mcp/"],
    ["refuses", "https://localhost:3300/mcp"],
    ["refuses", "http://localhost:3300/team-b/mcp"],
    ["refuses", "http://localhost:3300/"],
    ["refuses", "http://localhost:3300/MCP"],
    ["refuses", "http://localhost:3300/mcp?x=1"],
    ["refuses", "http://localhost:3300/mcp#fragment"],
    ["refuses", "http://user@localhost:3300/mcp"],
    // red-first-pin: refuses http://localhost:4400/mcp
    ["refuses", "http://localhost:4400/mcp"],
    // red-first-pin: refuses invalid-url
    ["refuses", "invalid-url"],
  ])("%s %s", async (decision, serverUrl) => {
    const t = makeDeps();
    t.getOrganizationServer.mockResolvedValue({ ...EXISTING_ROW, serverUrl });
    t.resolveBearer.mockResolvedValue(JWT);
    stubProbeStatus(200);
    const result = await autoSetupLocalTwenty(t.deps);
    if (decision === "accepts") {
      expect(result.status).toBe("already-wired");
      expect(t.resolveBearer).toHaveBeenCalled();
    } else {
      expect(result).toEqual({ status: "skipped", reason: OTHER_WORKSPACE });
      expect(t.resolveBearer).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
    expect(t.docker).not.toHaveBeenCalled();
    expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
  });

  const probe = "resolve probe";
  const reuse = "resolve probe resolve fields";
  const mint = "seed mint";
  const rotate = "resolve probe seed mint attach resolve fields";
  const wire = "seed mint attach resolve fields";

  // Each case names the step, registry state, expected actions, report and initial flow.
  // A rotation starts local and gets a 401. A first wire starts empty.
  it.each([
    // red-first-pin: start / none
    ["start", "none", wire, "created", "first wire"],
    // red-first-pin: start / local
    ["start", "local", reuse, "already-wired", "reuse"],
    ["start", "path", "", "other", "reuse"],
    // red-first-pin: start / remote
    ["start", "remote", "", "other", "reuse"],
    // red-first-pin: start / throws
    ["start", "throws", "", "error", "reuse"],

    ["Nango check throws", "local", "", "already-wired", "reuse"],
    // red-first-pin: resolving probe / local
    ["resolving probe", "local", reuse, "already-wired", "reuse"],
    ["resolving probe", "path", "resolve", "other", "reuse"],
    ["resolving probe", "remote", "resolve", "other", "reuse"],
    ["resolving probe", "removed", "resolve", "missing", "reuse"],
    ["resolving probe", "throws", "resolve", "unreadable", "reuse"],

    // red-first-pin: after 401 / local
    ["after 401", "local", rotate, "already-wired", "rotate"],
    ["after 401", "path", probe, "other", "rotate"],
    ["after 401", "remote", probe, "other", "rotate"],
    ["after 401", "removed", probe, "missing", "rotate"],
    ["after 401", "throws", probe, "unreadable", "rotate"],
    // red-first-pin: handed after 401 / local
    ["handed after 401", "local", "resolve probe attach resolve fields", "already-wired", "rotate"],
    ["handed after 401", "path", probe, "other", "rotate"],
    ["handed after 401", "remote", probe, "other", "rotate"],
    ["handed after 401", "removed", probe, "missing", "rotate"],
    ["handed after 401", "throws", probe, "unreadable", "rotate"],

    // red-first-pin: before handed attach / none
    ["before handed attach", "none", "attach resolve fields", "created", "first wire"],
    ["before handed attach", "appears", "", "created", "first wire"],
    ["before handed attach", "path", "", "other", "first wire"],
    ["before handed attach", "remote", "", "other", "first wire"],
    ["before handed attach", "throws", "", "unreadable", "first wire"],
    // red-first-pin: before seed / none
    ["before seed", "none", wire, "created", "first wire"],
    ["before seed", "path", "", "other", "first wire"],
    ["before seed", "remote", "", "other", "first wire"],
    ["before seed", "throws", "", "unreadable", "first wire"],
    ["before seed", "appears", "", "created", "first wire"],
    // red-first-pin: after seed / none
    ["after seed", "none", wire, "created", "first wire"],
    // red-first-pin: after seed / local
    ["after seed", "local", rotate, "already-wired", "rotate"],
    ["after seed", "appears", "seed", "created", "first wire"],
    ["after seed", "removed", "resolve probe seed", "missing", "rotate"],
    ["after seed", "remote", "seed", "other", "first wire"],
    ["after seed", "path", "seed", "other", "first wire"],
    ["after seed", "throws", "seed", "unreadable", "first wire"],

    // red-first-pin: after mint / none
    ["after mint", "none", wire, "created", "first wire"],
    // red-first-pin: after mint / local
    ["after mint", "local", rotate, "already-wired", "rotate"],
    ["after mint", "appears", mint, "created", "first wire"],
    ["after mint", "path", mint, "other", "first wire"],
    ["after mint", "remote", mint, "other", "first wire"],
    ["after mint", "removed", "resolve probe seed mint", "missing", "rotate"],
    ["after mint", "throws", mint, "unreadable", "first wire"],

    // red-first-pin: before fields / local
    ["before fields", "local", reuse, "already-wired", "reuse"],
    ["before fields", "path", probe, "other", "reuse"],
    ["before fields", "remote", probe, "other", "reuse"],
    ["before fields", "removed", probe, "missing", "reuse"],
    ["before fields", "throws", probe, "unreadable working", "reuse"],
    // red-first-pin: resolving fields / local
    ["resolving fields", "local", reuse, "already-wired", "reuse"],
    ["resolving fields", "path", "resolve probe resolve", "other", "reuse"],
    ["resolving fields", "remote", "resolve probe resolve", "other", "reuse"],
    ["resolving fields", "removed", "resolve probe resolve", "missing", "reuse"],
    ["resolving fields", "throws", "resolve probe resolve", "unreadable working", "reuse"],

    // red-first-pin: failed attach / none
    ["failed attach", "none", "seed mint attach", "missing", "first wire"],
    // red-first-pin: failed attach / local
    ["failed attach", "local", "seed mint attach", "created", "first wire"],
    ["failed attach", "path", "seed mint attach", "other", "first wire"],
    ["failed attach", "remote", "seed mint attach", "other", "first wire"],
    ["failed attach", "removed", "resolve probe seed mint attach", "missing", "rotate"],
    // red-first-pin: failed attach / throws
    ["failed attach", "throws", "seed mint attach", "unreadable", "first wire"],
    ["failed rotation", "throws", "resolve probe seed mint attach", "unreadable", "rotate"],
    ["failed rotation", "remote", "resolve probe seed mint attach", "other", "rotate"],
    ["failed rotation", "path", "resolve probe seed mint attach", "other", "rotate"],
    // red-first-pin: failed rotation / local
    ["failed rotation", "local", "resolve probe seed mint attach", "already-wired", "rotate"],

    ["successful attach", "none", "seed mint attach", "missing", "first wire"],
    // red-first-pin: successful attach / local
    ["successful attach", "local", wire, "created", "first wire"],
    ["successful attach", "path", "seed mint attach", "other", "first wire"],
    ["successful attach", "remote", "seed mint attach", "other", "first wire"],
    ["successful attach", "removed", "resolve probe seed mint attach", "missing", "rotate"],
    ["successful attach", "throws", "seed mint attach", "unreadable working", "first wire"],

    // red-first-pin: making fields / local
    ["making fields", "local", reuse, "already-wired", "reuse"],
    ["making fields", "path", reuse, "other", "reuse"],
    ["making fields", "remote", reuse, "other", "reuse"],
    ["making fields", "removed", reuse, "missing", "reuse"],
    ["making fields", "throws", reuse, "unreadable working", "reuse"],
  ])("%s / %s", async (step, state, expectedActions, report, flow) => {
    const t = makeDeps();
    const foreignKey = "foreign-secret";
    const rows = {
      local: EXISTING_ROW,
      path: { ...EXISTING_ROW, serverUrl: "http://localhost:3300/team-b/mcp" },
      remote: { ...EXISTING_ROW, serverUrl: "https://crm.example.com/mcp" },
      none: null,
      removed: null,
      appears: EXISTING_ROW,
      throws: null,
    };
    let current = flow === "first wire" ? "none" : "local";
    const change = (at: string) => {
      if (step === at) current = state;
    };
    change("start");
    t.getOrganizationServer.mockImplementation(async () => {
      if (current === "throws") throw new Error(foreignKey);
      return rows[current as keyof typeof rows];
    });
    if (step.includes("handed")) withoutDocker(t, HANDED);
    vi.mocked(t.deps.nango.isNangoConfigured).mockImplementation(() => {
      if (step === "Nango check throws") throw new Error(foreignKey);
      change("before handed attach");
      change("before seed");
      return true;
    });

    const actions: string[] = [];
    const refused = flow === "rotate";
    t.resolveBearer.mockImplementation(async (row) => {
      const forProbe = actions.length === 0;
      actions.push("resolve");
      change(forProbe ? "resolving probe" : "resolving fields");
      return row.serverUrl === LOCAL_TWENTY.mcpUrl ? JWT : foreignKey;
    });
    t.docker.mockImplementation((_container, args: string[]) => {
      const generating = args.includes("workspace:generate-api-key");
      actions.push(generating ? "mint" : "seed");
      change(generating ? "after mint" : "after seed");
      return { code: 0, out: generating ? JWT : "" };
    });
    t.devAttachTwentyBearer.mockImplementation(async () => {
      actions.push("attach");
      const failed = step.startsWith("failed");
      if (!failed) current = "local";
      change("failed attach");
      change("failed rotation");
      change("successful attach");
      return { resolved: !failed, connectionId: failed ? null : "twenty-workspace" };
    });
    const { fetchMock } = stubTwentyMcp();
    const requests = vi.fn(async (url: string, init: Parameters<typeof fetchMock>[1]) => {
      if (url === LOCAL_TWENTY.mcpUrl) {
        if (!actions.includes("fields")) actions.push("fields");
        const response = await fetchMock(url, init);
        if (init.body.includes("create_field_metadata")) change("making fields");
        return response;
      }
      actions.push("probe");
      change("after 401");
      change("handed after 401");
      change("before fields");
      return { ok: !refused, status: refused ? 401 : 200 };
    });
    vi.stubGlobal("fetch", requests);

    const result = await autoSetupLocalTwenty(t.deps);
    expect(JSON.stringify(requests.mock.calls)).not.toContain(foreignKey);
    expect(JSON.stringify(t.devAttachTwentyBearer.mock.calls)).not.toContain(foreignKey);
    expect(surfacedText(t, result)).not.toContain(foreignKey);
    expect(actions.join(" ")).toBe(expectedActions);
    if (step === "making fields") {
      expect(fetchMock.mock.calls.some(([, init]) => init.body.includes("create_field_metadata"))).toBe(true);
    }
    if (report === "error") {
      expect(result).toEqual({ status: "error", reason: "dev-setup-probe-failed" });
    } else if (report === "created" || report === "already-wired") {
      expect(result.status).toBe(report);
      expect(result).not.toHaveProperty("reason");
    } else {
      const reasons = {
        missing: expect.stringMatching(/^No Twenty row exists/),
        other: OTHER_WORKSPACE,
        unreadable: expect.stringMatching(/^No working Twenty bearer was attached \(.+\)$/),
        "unreadable working": "The Twenty row could not be read after the set-up",
      };
      expect(result).toEqual({ status: "skipped", reason: reasons[report as keyof typeof reasons] });
    }
  });
});
