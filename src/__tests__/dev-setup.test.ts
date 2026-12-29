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
  /** What the container answers when it is asked for its own address. */
  address: ReturnType<typeof vi.fn>;
  resolveBearer: ReturnType<typeof vi.fn>;
  importNangoConnection: ReturnType<typeof vi.fn>;
  getNangoCredentials: ReturnType<typeof vi.fn>;
  devAttachTwentyBearer: ReturnType<typeof vi.fn>;
  upsertServer: ReturnType<typeof vi.fn>;
  getServerById: ReturnType<typeof vi.fn>;
};

function makeDeps(): Fakes {
  const docker = vi.fn(() => ({ code: 0, out: "" }));
  const address = vi.fn(() => ({ code: 0, out: "" }));
  const resolveBearer = vi.fn(async () => null);
  const importNangoConnection = vi.fn(async () => null);
  const getNangoCredentials = vi.fn(async () => null);
  // Sanctioned host attach (cinatra#1238) — defaults to a resolved bearer.
  const devAttachTwentyBearer = vi.fn(async () => ({ resolved: true, connectionId: "twenty-workspace" }));
  const upsertServer = vi.fn();
  const getServerById = vi.fn(() => null);
  const deps = {
    registry: {
      getServerById,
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
      dockerExecCapture: (name: string, args: string[]) => ((args[0] === "printenv" ? address : docker) as (...a: unknown[]) => unknown)(name, args),
      isLocalhostUrl: vi.fn(() => true),
      trimTrailingSlashes: (s: string) => s,
    },
    log: vi.fn(),
  } as unknown as TwentyDevSetupDeps;
  return { deps, docker, address, resolveBearer, importNangoConnection, getNangoCredentials, devAttachTwentyBearer, upsertServer, getServerById };
}

function stubProbeStatus(status: number) {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: status < 300, status }) as Response));
}

const EXISTING_ROW = { id: "twenty-workspace", nangoConnectionId: "twenty-workspace" } as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ensureTwentyBearerAttached", () => {
  it("REUSE on an authenticating bearer — no mint, no import", async () => {
    const t = makeDeps();
    t.resolveBearer.mockResolvedValueOnce(JWT);
    stubProbeStatus(200);

    const r = await ensureTwentyBearerAttached(t.deps, EXISTING_ROW);

    expect(r).toMatchObject({ working: true, minted: false, nangoConnectionId: "twenty-workspace" });
    expect(t.docker).not.toHaveBeenCalled();
    expect(t.importNangoConnection).not.toHaveBeenCalled();
  });

  it("KEEP on an indeterminate probe (5xx) — never mint a duplicate on a blip", async () => {
    const t = makeDeps();
    t.resolveBearer.mockResolvedValueOnce(JWT);
    stubProbeStatus(503);

    const r = await ensureTwentyBearerAttached(t.deps, EXISTING_ROW);

    expect(r).toMatchObject({ working: true, minted: false });
    expect(r.note).toMatch(/probe-indeterminate/);
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("NO mint on an unresolved credential with a prior connection (transient Nango blip)", async () => {
    const t = makeDeps();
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
    // The host writer runs saveTwentyConnection (identity + grant seed) and
    // reports the gated resolver mints a bearer.
    t.devAttachTwentyBearer.mockResolvedValueOnce({ resolved: true, connectionId: "twenty-workspace" });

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
    const t = makeDeps();
    t.resolveBearer.mockResolvedValueOnce("stale-jwt");
    stubProbeStatus(401);
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" }) // seed
      .mockReturnValueOnce({ code: 0, out: `key: ${JWT}\n` }); // mint
    t.devAttachTwentyBearer.mockResolvedValueOnce({ resolved: true, connectionId: "twenty-workspace" });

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

  it("OLDER HOST without the dev-attach writer → soft not-working, no docker exec", async () => {
    const t = makeDeps();
    (t.deps.registry as { devAttachTwentyBearer?: unknown }).devAttachTwentyBearer = undefined;

    const r = await ensureTwentyBearerAttached(t.deps, null);

    expect(r).toMatchObject({ working: false, minted: false });
    expect(r.note).toMatch(/dev-attach writer \(older host\)/);
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("SECRET BOUNDARY: a throwing dev-attach writer whose message echoes the JWT → fixed 'attach-failed' note, never the raw message", async () => {
    const t = makeDeps();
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
  it("wires the workspace row with the Layer-B catalog allowlist and a minted bearer", async () => {
    const t = makeDeps();
    t.getServerById.mockReturnValueOnce(null); // first wire
    t.docker
      .mockReturnValueOnce({ code: 0, out: "" })
      .mockReturnValueOnce({ code: 0, out: JWT });
    t.devAttachTwentyBearer.mockResolvedValueOnce({ resolved: true, connectionId: "twenty-workspace" });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("created");
    expect(t.upsertServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: LOCAL_TWENTY.rowId,
        serverUrl: LOCAL_TWENTY.mcpUrl,
        scope: "workspace",
        enabled: true,
        allowedTools: null,
        allowedCatalogTools: [...LOCAL_TWENTY.allowedCatalogTools],
      }),
    );
  });

  it("container down → skipped with a hint at the connector's own compose file", async () => {
    const t = makeDeps();
    (t.deps.helpers.probeDockerContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("skipped");
    if (r.status !== "skipped") throw new Error("expected skipped");
    expect(r.reason).toMatch(/cinatra\/dev\/services\/compose\.yml/);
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

  it("NEVER-THROW: a throwing getServerById yields a soft-fail status, not a rejection", async () => {
    const t = makeDeps();
    t.getServerById.mockImplementationOnce(() => {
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
    expect(t.upsertServer).toHaveBeenCalledWith(
      expect.objectContaining({ id: LOCAL_TWENTY.rowId, nangoConnectionId: "twenty-workspace", enabled: true }),
    );
  });

  it("NO DOCKER + HANDED KEY + an existing row whose bearer authenticates: REUSE — no attach, no duplicate", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.getServerById.mockReturnValue(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce(JWT);
    stubProbeStatus(200);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("already-wired");
    if (r.status !== "already-wired") throw new Error("expected already-wired");
    expect(r.detail).toContain("bearer present");
    expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
    expect(t.docker).not.toHaveBeenCalled();
    expect(t.upsertServer).toHaveBeenCalledWith(expect.objectContaining({ nangoConnectionId: "twenty-workspace" }));
  });

  it("NO DOCKER + HANDED KEY + an existing row on an indeterminate probe: KEEP — no attach", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.getServerById.mockReturnValue(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce(JWT);
    stubProbeStatus(503);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("already-wired");
    expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("NO DOCKER + HANDED KEY + an existing row on a definite 401: ROTATE with the handed key, never a docker mint", async () => {
    const t = withoutDocker(makeDeps(), HANDED);
    t.getServerById.mockReturnValue(EXISTING_ROW);
    t.resolveBearer.mockResolvedValueOnce("stale-jwt");
    stubProbeStatus(401);

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("already-wired");
    expect(t.devAttachTwentyBearer).toHaveBeenCalledTimes(1);
    expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({ instanceUrl: LOCAL_TWENTY.serverUrl, apiKey: HANDED });
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("a handed key never mints over an unresolved credential or without Nango (reuse-first rules hold)", async () => {
    const unresolved = makeDeps();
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
      expect(r.reason).toBe(`${LOCAL_TWENTY.containerName} not running (start cinatra/dev/services/compose.yml: docker compose -f <file> up -d --wait)`);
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
        t.getServerById.mockReturnValue(EXISTING_ROW);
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
      const outcome = await ensureTwentyBearerAttached(direct.deps, direct.deps.registry.getServerById(LOCAL_TWENTY.rowId), {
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
      expect(r.reason).toMatch(/cinatra\/dev\/services\/compose\.yml/);
      expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
    }
  });

  describe("the development services under another name or port", () => {
    const PREFIX_ENV_VAR = "CINATRA_EXT_CINATRA_HAI_STWENTY_HCONNECTOR__DEV_CONTAINER_PREFIX";

    /** Docker with one server container: its address, a seed and a mint. */
    function runningAt(serverUrl: string): Fakes {
      const t = makeDeps();
      t.address.mockReturnValue({ code: 0, out: `${serverUrl}\n\n` });
      t.docker.mockImplementation(((_name: string, args: string[]) => ({
        code: 0,
        out: args.includes("workspace:generate-api-key") ? JWT : "",
      })) as never);
      return t;
    }
    const start = (t: Fakes, overrides: Record<string, string>) =>
      runDevSetup(ctxFor(t, { resolveEnvOverrides: () => overrides }));

    it("another prefix: probes, mints, attaches and wires the Twenty of that container, at the address it reports", async () => {
      const t = runningAt("http://localhost:9330");
      const r = await start(t, { devContainerPrefix: "cinatra-other" });

      expect(t.deps.helpers.probeDockerContainer).toHaveBeenCalledWith("cinatra-other-1");
      expect(t.address).toHaveBeenCalledWith("cinatra-other-1", ["printenv", "SERVER_URL"]);
      expect(t.deps.helpers.probeHttp).toHaveBeenCalledWith("http://localhost:9330/healthz");
      expect(new Set(t.docker.mock.calls.map((call: unknown[]) => call[0]))).toEqual(new Set(["cinatra-other-1"]));
      expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({ instanceUrl: "http://localhost:9330", apiKey: JWT });
      expect(t.upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: "http://localhost:9330/mcp" }));
      expect(r).toMatchObject({ status: "created", siteUrl: "http://localhost:9330" });
    });

    it("a saved key is checked at the address the container reports", async () => {
      const t = runningAt("http://localhost:9330");
      t.getServerById.mockReturnValue(EXISTING_ROW);
      t.resolveBearer.mockResolvedValue("saved-key" as never);
      stubProbeStatus(200);
      await start(t, {});

      const asked = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]));
      expect(asked.length).toBeGreaterThan(1);
      for (const url of asked) expect(url).toMatch(/^http:\/\/localhost:9330\//);
      expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
    });

    it("an empty prefix is the default one", async () => {
      const t = runningAt(LOCAL_TWENTY.serverUrl);
      await start(t, { devContainerPrefix: "" });

      expect(t.deps.helpers.probeDockerContainer).toHaveBeenCalledWith(LOCAL_TWENTY.containerName);
      expect(t.upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: LOCAL_TWENTY.mcpUrl }));
    });

    it("a prefix the host does not accept skips the setup and names the variable", async () => {
      for (const devContainerPrefix of ["other", "cinatra-", "cinatra-Other", "cinatra--other", "cinatra-other-"]) {
        const t = runningAt("http://localhost:9330");
        const r = await start(t, { devContainerPrefix });

        expect(r).toEqual({
          status: "skipped",
          reason: `Invalid container prefix for ${PREFIX_ENV_VAR} (cinatra- and small letters, digits and single hyphens)`,
        });
        expect(t.address).not.toHaveBeenCalled();
        expect(t.upsertServer).not.toHaveBeenCalled();
      }
    });

    it("a container without a usable address: no key is used and the row stays as it is", async () => {
      const answers = [
        { code: 1, out: "http://localhost:9330" },
        { code: 0, out: "" },
        { code: 0, out: "https://crm.example.com" },
        { code: 0, out: "http://localhost:9330/other" },
      ];
      for (const answer of answers) {
        for (const existing of [null, EXISTING_ROW]) {
          const t = runningAt("");
          t.address.mockReturnValue(answer);
          t.getServerById.mockReturnValue(existing);
          t.resolveBearer.mockResolvedValue("saved-key" as never);
          stubProbeStatus(200);
          const r = await start(t, { devContainerPrefix: "cinatra-other" });

          expect(fetch).not.toHaveBeenCalled();
          expect(t.docker).not.toHaveBeenCalled();
          expect(t.devAttachTwentyBearer).not.toHaveBeenCalled();
          expect(t.upsertServer).not.toHaveBeenCalled();
          expect(r).toEqual({
            status: "skipped",
            reason: "cinatra-other-1 reports no local address (start cinatra/dev/services/compose.yml: docker compose -f <file> up -d --wait)",
          });
        }
      }
    });

    it("the default container that cannot be asked: no key is used and the row stays as it is", async () => {
      const answers = [
        { code: 1, out: "\nError response from daemon: the container is paused" },
        { code: -1, out: "" },
        { code: 126, out: "" },
      ];
      for (const answer of answers) {
        const t = runningAt("");
        t.address.mockReturnValue(answer);
        t.getServerById.mockReturnValue(EXISTING_ROW);
        t.resolveBearer.mockResolvedValue("saved-key" as never);
        stubProbeStatus(200);
        const r = await start(t, {});

        expect(fetch).not.toHaveBeenCalled();
        expect(t.upsertServer).not.toHaveBeenCalled();
        expect(r.status).toBe("skipped");
      }
    });

    it("the default container with no address set is at the default address", async () => {
      for (const code of [0, 1]) {
        const t = runningAt("");
        t.address.mockReturnValue({ code, out: "\n" });
        await start(t, {});

        expect(t.upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: LOCAL_TWENTY.mcpUrl }));
      }
    });

    describe("the key check of the hand-over", () => {
      /** The hook with a host that hands over and asks for a check of the key at the row's address. */
      async function handOverAt(t: Fakes, serverUrl: string, overrides: Record<string, string> = {}) {
        const said: string[] = [];
        (t.deps.helpers as unknown as Record<string, unknown>).reownRefusedFixtureConnection = async (input: {
          checkKey: (i: { apiKey: string; serverUrl: string }) => Promise<string>;
        }) => {
          said.push(await input.checkKey({ apiKey: "saved-key", serverUrl }));
          return "deferred";
        };
        stubProbeStatus(401);
        await start(t, overrides);
        return said;
      }

      it("sends the key to no other local port than that of the container", async () => {
        expect(await handOverAt(runningAt(LOCAL_TWENTY.serverUrl), "http://localhost:9330/mcp")).toEqual(["unreachable"]);
        expect(fetch).not.toHaveBeenCalled();
        const stopped = withoutDocker(makeDeps());
        expect(await handOverAt(stopped, "http://localhost:9330/mcp")).toEqual(["unreachable"]);
        expect(fetch).not.toHaveBeenCalled();
      });

      it("checks the key at the port of the container, and at an address elsewhere as before", async () => {
        expect(await handOverAt(runningAt("http://localhost:9330"), "http://localhost:9330/mcp")).toEqual(["unauthorized"]);
        expect(await handOverAt(withoutDocker(makeDeps(), undefined), "https://crm.example.com/mcp")).toEqual(["unauthorized"]);
      });

      it("a preview with a handed key checks at its fixed forward", async () => {
        const t = withoutDocker(makeDeps());
        expect(await handOverAt(t, LOCAL_TWENTY.mcpUrl, { devApiKey: HANDED })).toEqual(["unauthorized"]);
      });
    });

    it("a handed key uses the forward of the preview, also next to another prefix", async () => {
      for (const devContainerPrefix of ["cinatra-other", "other"]) {
        const t = withoutDocker(makeDeps());
        const r = await start(t, { devApiKey: HANDED, devContainerPrefix });

        expect(t.devAttachTwentyBearer).toHaveBeenCalledWith({ instanceUrl: LOCAL_TWENTY.serverUrl, apiKey: HANDED });
        expect(t.upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: LOCAL_TWENTY.mcpUrl }));
        expect(r.status).toBe("created");
      }
    });
  });
});

describe("manifest: the host-handed key's env var", () => {
  it("declares exactly the handed key and the prefix of the development services", async () => {
    const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL, encoding: "utf-8") => string }>("node:fs");
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as {
      name: string;
      cinatra: { envOverrides?: Record<string, string> };
    };
    expect(pkg.cinatra.envOverrides).toEqual({
      [HANDED_ENV_VAR]: "secrets:devApiKey",
      CINATRA_EXT_CINATRA_HAI_STWENTY_HCONNECTOR__DEV_CONTAINER_PREFIX: "settings:devContainerPrefix",
    });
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

const WIRED_ROW = { id: "twenty-workspace", nangoConnectionId: "twenty-workspace", serverUrl: LOCAL_TWENTY.mcpUrl } as never;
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
  t.getServerById.mockReturnValueOnce(null).mockReturnValue(WIRED_ROW);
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
    expect(t.resolveBearer).toHaveBeenCalledWith(WIRED_ROW);
    // The fields are made only once the row exists.
    expect(t.upsertServer.mock.invocationCallOrder[0]).toBeLessThan(twenty.fetchMock.mock.invocationCallOrder[0]);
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

  it("no working bearer: Twenty is asked nothing about fields and the status reads as before", async () => {
    const t = makeDeps();
    (t.deps.nango.isNangoConfigured as ReturnType<typeof vi.fn>).mockReturnValue(false);
    t.resolveBearer.mockResolvedValue(JWT);
    const twenty = stubTwentyMcp();

    const r = await autoSetupLocalTwenty(t.deps);

    expect(twenty.fetchMock).not.toHaveBeenCalled();
    if (r.status !== "created") throw new Error("expected created");
    expect(r.detail).not.toContain("custom fields");
  });

  it("a key without the data-model permission: one fixed hint is logged and the hook still wires the row", async () => {
    const t = firstWireWithResolvableKey();
    stubTwentyMcp({ dataModel: false });

    const r = await autoSetupLocalTwenty(t.deps);

    expect(r.status).toBe("created");
    expect(t.upsertServer).toHaveBeenCalledTimes(1);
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
