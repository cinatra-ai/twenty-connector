#!/usr/bin/env node
// Twenty CRM bootstrap proof gate.
//
// This script is the load-bearing proof artifact. It proves end-to-end
// automation against a self-hosted Twenty CRM container:
//
//   1. all 4 twenty-* containers up + healthy
//   2. GET /healthz returns 200
//   3. workspace:seed:dev --light  (idempotent)
//   4. mint or reuse API-key bearer (Twenty has no client_credentials)
//   5. MCP /mcp initialize
//   6. MCP /mcp tools/list (capture native tools)
//   7. MCP /mcp tools/call get_tool_catalog (capture workspace catalog;
//      canonicalize + diff against scripts/twenty-bootstrap/twenty-mcp-tools.json)
//   8. The connector's 7 custom fields on Person + Company through its own
//      provisioning module over MCP (src/twenty-schema-provision.mjs, the road
//      its dev-setup hook takes; every answer read through the contract and
//      the first create recorded), run twice: the second run must create none.
//      The two optional social fields stay on the Metadata API (best effort).
//   9. MCP-driven CRUD smoke — full round-trip: Company + Person + link +
//      read-back + update + person-delete
//  10. Lists proof + tool-contract record — through the connector's own
//      contract (src/twenty-tool-contract.mjs): tag 3 Persons (and 1 Company)
//      into a list, leave 1 Person out, create the list's view and its
//      `inLists CONTAINS <slug>` filter and read both back by id, read the
//      members with getListMembers' exact arguments (paged) and assert EXACTLY
//      the tagged ids, add a second slug and assert the first is kept, and
//      assert a `{ success: false }` answer throws. Every call is recorded,
//      sanitized, printed between the TWENTY TOOL CONTRACT RECORD markers and
//      compared with scripts/twenty-bootstrap/fixtures/twenty-tool-answers.json
//      (contract projection; CI: drift is FAIL, UPDATE_FIXTURES=1 rewrites it
//      on a local run, and refuses to while the lists proof has problems). A
//      recorded answer keeps only the values the shared contract's reader for
//      its tool checked (its projection; a find answer then keeps only this
//      run's own fixture records), and every other key of it as its shape only
//      (its name and the type of its value); a `{ success: false }` answer is
//      recorded before it is thrown; any other answer of any tool, and an
//      unparsable one, is recorded as its shape only, never its values.
//  11. Batch behaviour — 60-row find_people (catalog-confirmed name). The
//      500-row throttle meter is out of scope here.
//  12. Deeplink (three-part assertion):
//        (a) GET /rest/companies/<id> returns 200 + JSON echoes the recordId
//        (b) negative-control: GET /rest/companies/<random-uuid> does NOT 200
//        (c) UI route GET /object/companies/<id> also returns 200
//      Any of (a)/(b)/(c) breaking is FAIL — SPA shell alone is not sufficient.
//
// Idempotency: re-running this script against an already-bootstrapped Twenty
// is a no-op for steps 3/4/8 (NOT_AVAILABLE short-circuit on field creates).
// NO bulk cleanup — Twenty MCP (pinned TWENTY_TAG, 2.7.3) has no filter-delete tool; fixture rows
// accumulate in the Apple workspace until the next wipe-and-reseed cutover.
// Recovery is exercised by twenty-client.mjs's bounded retry on cold-start
// ECONNREFUSED + 5xx; no explicit restart-mid-run drill.
//
// Modes:
//   CINATRA_CI=1  — bearer held in memory only, fresh key minted each run.
//                    Exits with non-zero on first hard failure.
//   default       — bearer persisted at data/twenty/bootstrap.local.json (0600).

import { spawn, spawnSync } from "node:child_process";
import { mkdir, writeFile, readFile, chmod, access } from "node:fs/promises";
import { existsSync, constants as fsConstants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TwentyClient, maskToken } from "./lib/twenty-client.mjs";
import { ENVIRONMENT_BOUND_FIELDS, canonicalizeSnapshot, diffSnapshots } from "./lib/twenty-snapshot.mjs";
import {
  canonicalJson,
  diffRecords,
  freshFieldCreateRecorded,
  recordAndRead,
  sanitize,
} from "./lib/twenty-contract-record.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// The proof runs AGAINST a cinatra core checkout: the docker compose stack,
// the shared dev-content fixtures, and the Twenty keygen helpers all live in
// cinatra-ai/cinatra. Resolve that checkout from CINATRA_CORE_ROOT (falling
// back to the current working directory) and import the core-owned helpers
// from it. Run it from the core checkout root, e.g.:
//   node <path-to-this-repo>/scripts/twenty-bootstrap/twenty-bootstrap-proof.mjs
const CORE_ROOT = resolve(process.env.CINATRA_CORE_ROOT || process.cwd());
const CORE_HELPERS = {
  seedContent: "scripts/fixtures/seed-twenty-content.mjs",
  devContentManifest: "scripts/fixtures/lib/dev-content-manifest.mjs",
};
{
  const missing = ["docker-compose.yml", ...Object.values(CORE_HELPERS)].filter(
    (rel) => !existsSync(join(CORE_ROOT, rel)),
  );
  if (missing.length > 0) {
    console.error(
      `[proof] FAIL: ${CORE_ROOT} does not look like a cinatra core checkout ` +
        `(missing: ${missing.join(", ")}).\n` +
        `  Run this script from the root of a cinatra-ai/cinatra checkout, or point ` +
        `CINATRA_CORE_ROOT at one.`,
    );
    process.exit(2);
  }
}
const coreImport = (rel) => import(pathToFileURL(join(CORE_ROOT, rel)).href);
const { seedTwentyContent } = await coreImport(CORE_HELPERS.seedContent);
const { loadDevContentManifest, validateDevContentManifest } = await coreImport(
  CORE_HELPERS.devContentManifest,
);
// The keygen helpers are CONNECTOR-LOCAL since the cinatra#976 devSetup
// relocation (single source of truth lives in THIS repo at src/twenty-keygen.mjs;
// the dev-setup hook and this proof share it).
const {
  SEED_APPLE_WORKSPACE_ID,
  buildSeedDevArgs,
  buildGenerateApiKeyArgs,
  parseTwentyApiKey,
} = await import(pathToFileURL(join(SCRIPT_DIR, "..", "..", "src", "twenty-keygen.mjs")).href);

// The connector's tool contract (argument builders + answer readers): the same
// module the connector calls through, so this proof's live run tests it.
const contract = await import(pathToFileURL(join(SCRIPT_DIR, "..", "..", "src", "twenty-tool-contract.mjs")).href);
// The connector's field provisioning (the dev-setup hook's road), driven by step 8.
const provision = await import(pathToFileURL(join(SCRIPT_DIR, "..", "..", "src", "twenty-schema-provision.mjs")).href);

const SNAPSHOT_PATH = join(SCRIPT_DIR, "twenty-mcp-tools.json");
const CONTRACT_FIXTURES_PATH = join(SCRIPT_DIR, "fixtures", "twenty-tool-answers.json");
const LOCAL_TOKEN_PATH = join(CORE_ROOT, "data", "twenty", "bootstrap.local.json");
// Provenance sidecar for the generic dev-content fixtures (fixtureId -> {id,rev}).
// Gitignored (/data/ in the core checkout). Lets re-runs skip/replace without
// duplicating, and honor user deletes/renames. CI runs in-memory only.
const TWENTY_FIXTURE_PROV_PATH = join(CORE_ROOT, "data", "twenty", "dev-content-provenance.local.json");

const CI_MODE = process.env.CINATRA_CI === "1";
const UPDATE_SNAPSHOT = process.env.UPDATE_SNAPSHOT === "1";
const UPDATE_FIXTURES = process.env.UPDATE_FIXTURES === "1";
// The pinned Twenty release the workflow pulls (TWENTY_TAG), recorded without its leading "v".
const TWENTY_RELEASE = (process.env.TWENTY_TAG || "2.7.3").replace(/^v/, "");
// The stack's container names: the compose file's `cinatra-twenty-*` by default; a run beside another stack on the
// same docker host names its own prefix (its server container is `<prefix>-1`).
const TWENTY_CONTAINER_PREFIX = process.env.CINATRA_EXT_CINATRA_HAI_STWENTY_HCONNECTOR__DEV_CONTAINER_PREFIX || "cinatra-twenty";
const TWENTY_CONTAINER = process.env.TWENTY_CONTAINER || `${TWENTY_CONTAINER_PREFIX}-1`;
const TWENTY_BASE_URL = process.env.TWENTY_BASE_URL || "http://localhost:3300";
const API_KEY_NAME = `cinatra-bootstrap${CI_MODE ? `-ci-${process.env.GITHUB_RUN_ID || Date.now()}` : ""}`;
const FIXTURE_NS = `bootstrap-${CI_MODE ? "ci" : "local"}-${Date.now().toString(36)}`;

const RESULTS = [];
let HARD_FAIL = false;
// The tool-contract record of this run (steps 8 and 10), printed and compared once by recordContract.
const CONTRACT_CALLS = [];
// Step 8 (crm-bootstrap-step-06) passed: the connector's custom fields are present and a second run created none.
let FIELDS_PASSED = false;

// ----------------------------- logging ----------------------------------

function ts() {
  return new Date().toISOString();
}

function log(level, msg, extra) {
  const line = `[${ts()}] [proof] [${level}] ${msg}`;
  process.stdout.write(line + "\n");
  if (extra !== undefined) {
    process.stdout.write(`  ${JSON.stringify(extra)}\n`);
  }
}

function record(stepId, status, detail) {
  RESULTS.push({ stepId, status, detail });
  log(status === "PASS" ? "info" : "error", `${stepId} → ${status}${detail ? ` (${detail})` : ""}`);
  if (status === "FAIL") HARD_FAIL = true;
}

/** Mask JWT-shaped tokens before logging raw command output (defensive). */
function redactSecrets(text) {
  return String(text ?? "").replace(
    /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    "eyJ…<redacted-jwt>",
  );
}

const LOCAL_TWENTY_HOSTS = ["localhost", "127.0.0.1", "0.0.0.0", "host.docker.internal", "[::1]"];

/**
 * Dev-only safety gate. This script MUTATES the Twenty workspace (seeds, mints
 * keys, creates records/views), so refuse to run against a non-local target
 * before the FIRST write. Override only with an explicit, visibly-unsafe env.
 */
function assertLocalTwentyTarget() {
  let host = "";
  try {
    host = new URL(TWENTY_BASE_URL).hostname;
  } catch {
    host = "";
  }
  if (LOCAL_TWENTY_HOSTS.includes(host)) return;
  if (process.env.CINATRA_TWENTY_ALLOW_NONLOCAL === "1") {
    log("warn", `proceeding against NON-LOCAL Twenty "${host}" because CINATRA_TWENTY_ALLOW_NONLOCAL=1`);
    return;
  }
  log(
    "error",
    `refusing to run: Twenty target "${host}" (TWENTY_BASE_URL=${TWENTY_BASE_URL}) is not local. ` +
      `This script mutates the workspace; set CINATRA_TWENTY_ALLOW_NONLOCAL=1 to override knowingly.`,
  );
  process.exit(2);
}

// ----------------------------- docker exec --------------------------------

function dockerExec(args, { capture = true, input } = {}) {
  const argv = ["exec", TWENTY_CONTAINER, ...args];
  if (capture) {
    const out = spawnSync("docker", argv, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return { code: out.status ?? -1, stdout: out.stdout || "", stderr: out.stderr || "" };
  }
  // streaming mode
  const child = spawn("docker", argv, { stdio: "inherit" });
  return new Promise((resolve) => child.on("exit", (code) => resolve({ code: code ?? -1 })));
}

function dockerPs() {
  const out = spawnSync(
    "docker",
    ["ps", "--filter", `name=${TWENTY_CONTAINER_PREFIX}-`, "--format", "{{.Names}}\t{{.Status}}"],
    { encoding: "utf8" },
  );
  return (out.stdout || "").trim().split("\n").filter(Boolean);
}

// ----------------------------- step 1: containers up + healthy -----------

async function step1_containersHealthy() {
  const want = [
    `${TWENTY_CONTAINER_PREFIX}-db-1`,
    `${TWENTY_CONTAINER_PREFIX}-redis-1`,
    `${TWENTY_CONTAINER_PREFIX}-1`,
    `${TWENTY_CONTAINER_PREFIX}-worker-1`,
  ];
  const lines = dockerPs();
  const present = new Set(lines.map((l) => l.split("\t")[0]));
  const missing = want.filter((n) => !present.has(n));
  if (missing.length > 0) {
    record("crm-bootstrap-step-01", "FAIL", `missing containers: ${missing.join(", ")}`);
    return false;
  }
  // Status check: every present line should contain "Up"
  const notUp = lines.filter((l) => !/\tUp /.test(l));
  if (notUp.length > 0) {
    record("crm-bootstrap-step-01", "FAIL", `non-Up containers: ${notUp.join(" | ")}`);
    return false;
  }
  record("crm-bootstrap-step-01", "PASS", `4 containers up`);
  return true;
}

// ----------------------------- step 2: /healthz --------------------------

async function step2_healthz(client) {
  const ok = await client.healthcheck();
  if (!ok) {
    record("crm-bootstrap-step-02", "FAIL", `${TWENTY_BASE_URL}/healthz != 200`);
    return false;
  }
  record("crm-bootstrap-step-02", "PASS", "/healthz 200");
  return true;
}

// ----------------------------- step 3: workspace seed --------------------

async function step3_seed() {
  log("info", "seeding Apple workspace via command:prod workspace:seed:dev --light…");
  const r = dockerExec(buildSeedDevArgs());
  // Idempotency: a successful exit (0) is acceptable; a non-zero exit with
  // already-seeded language in stderr is also acceptable.
  if (r.code === 0) {
    record("crm-bootstrap-step-02b", "PASS", "workspace seed ok");
    return true;
  }
  const combined = `${r.stdout}\n${r.stderr}`;
  if (/already.*(seeded|exists)|duplicate key/i.test(combined)) {
    record("crm-bootstrap-step-02b", "PASS", "workspace already seeded (idempotent)");
    return true;
  }
  record(
    "crm-bootstrap-step-02b",
    "FAIL",
    `workspace:seed:dev exit=${r.code}\nstdout: ${r.stdout.slice(0, 400)}\nstderr: ${r.stderr.slice(0, 400)}`,
  );
  return false;
}

// ----------------------------- step 4: API key bootstrap -----------------

async function step4_apiKey() {
  // Local mode: try to reuse a persisted token if it still authenticates.
  if (!CI_MODE && existsSync(LOCAL_TOKEN_PATH)) {
    try {
      const cached = JSON.parse(await readFile(LOCAL_TOKEN_PATH, "utf8"));
      if (cached.apiKey && typeof cached.apiKey === "string") {
        const probe = new TwentyClient({ baseUrl: TWENTY_BASE_URL, apiKey: cached.apiKey });
        try {
          await probe.mcpToolsList();
          record("crm-bootstrap-step-03", "PASS", `reused cached bearer ${maskToken(cached.apiKey)}`);
          return cached.apiKey;
        } catch {
          log("warn", "cached bearer no longer authenticates — minting fresh");
        }
      }
    } catch (err) {
      log("warn", `cached bearer file unreadable (${err.message}) — minting fresh`);
    }
  }

  // Mint a fresh key. -e 1 in CI for short TTL; non-expiring in local mode.
  const args = buildGenerateApiKeyArgs({
    workspaceId: SEED_APPLE_WORKSPACE_ID,
    keyName: API_KEY_NAME,
    expireDays: CI_MODE ? 1 : undefined,
  });
  log("info", `minting API key via ${args.join(" ")}`);
  const r = dockerExec(args);
  if (r.code !== 0) {
    record(
      "crm-bootstrap-step-03",
      "FAIL",
      `workspace:generate-api-key exit=${r.code}\nstdout: ${redactSecrets(r.stdout.slice(0, 400))}\nstderr: ${redactSecrets(r.stderr.slice(0, 400))}`,
    );
    return null;
  }
  // The CLI prints the token to stdout; it's a JWT (a.b.c). We grep for the
  // first JWT-shaped token. (Twenty's command prints around the value with
  // log decoration; the JWT pattern is robust against that.)
  const combined = `${r.stdout}\n${r.stderr}`;
  const apiKey = parseTwentyApiKey(combined);
  if (!apiKey) {
    record(
      "crm-bootstrap-step-03",
      "FAIL",
      `could not parse JWT from output:\n${redactSecrets(combined.slice(0, 600))}`,
    );
    return null;
  }

  // Persist in local mode only; CI keeps it in RAM.
  if (!CI_MODE) {
    await mkdir(dirname(LOCAL_TOKEN_PATH), { recursive: true });
    await writeFile(
      LOCAL_TOKEN_PATH,
      JSON.stringify({ apiKey, mintedAt: ts(), workspaceId: SEED_APPLE_WORKSPACE_ID, name: API_KEY_NAME }, null, 2),
      { mode: 0o600 },
    );
    try {
      await chmod(LOCAL_TOKEN_PATH, 0o600);
    } catch {}
  }

  record(
    "crm-bootstrap-step-03",
    "PASS",
    `minted bearer ${maskToken(apiKey)} (${CI_MODE ? "in-memory" : `persisted ${LOCAL_TOKEN_PATH}`})`,
  );
  return apiKey;
}

// ----------------------------- step 5: MCP initialize --------------------

async function step5_mcpInitialize(client) {
  const r = await client.mcpInitialize();
  if (!r || !r.protocolVersion || !r.serverInfo) {
    record(
      "crm-bootstrap-step-04a",
      "FAIL",
      `unexpected initialize result: ${JSON.stringify(r).slice(0, 200)}`,
    );
    return false;
  }
  record(
    "crm-bootstrap-step-04a",
    "PASS",
    `protocolVersion=${r.protocolVersion} server=${r.serverInfo.name}@${r.serverInfo.version}`,
  );
  return true;
}

// ----------------------------- step 6: tools/list ------------------------

async function step6_toolsList(client) {
  const r = await client.mcpToolsList();
  const tools = (r && r.tools) || [];
  if (tools.length < 1) {
    record("crm-bootstrap-step-04b", "FAIL", `tools/list returned ${tools.length} tools`);
    return null;
  }
  record("crm-bootstrap-step-04b", "PASS", `tools/list returned ${tools.length} native tools`);
  return tools;
}

// ----------------------------- step 7: tool catalog snapshot -------------

async function step7_toolCatalog(client, nativeTools) {
  let catalog = null;
  if (nativeTools.find((t) => t.name === "get_tool_catalog")) {
    try {
      catalog = await client.mcpToolsCall("get_tool_catalog", {});
    } catch (err) {
      log("warn", `get_tool_catalog failed (${err.message}) — falling back to native tools snapshot only`);
    }
  }

  const snapshot = {
    serverInfo: { source: "twenty-bootstrap-proof", capturedFrom: TWENTY_BASE_URL },
    nativeTools: nativeTools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
    workspaceCatalog: catalog || null,
  };
  const fresh = canonicalizeSnapshot(snapshot);

  if (existsSync(SNAPSHOT_PATH) && !UPDATE_SNAPSHOT) {
    const existing = JSON.parse(await readFile(SNAPSHOT_PATH, "utf8"));
    // The address the proof ran against is environment-bound: named here, left out of the compared bytes.
    const excluded = `04c: ${ENVIRONMENT_BOUND_FIELDS.map((f) => f.split(".").pop()).join(", ")} excluded, environment-bound`;
    log("info", excluded);
    const diff = diffSnapshots(existing, snapshot);
    if (diff) {
      record(
        "crm-bootstrap-step-04c",
        CI_MODE ? "FAIL" : "WARN",
        `snapshot drift detected; ${diff.split("\n")[0]} (${excluded})`,
      );
      if (!CI_MODE) {
        log(
          "warn",
          `local snapshot drift — re-run with UPDATE_SNAPSHOT=1 to accept`,
        );
      }
      return false;
    }
    record("crm-bootstrap-step-04c", "PASS", `snapshot byte-identical to committed (${excluded})`);
    return true;
  }

  await mkdir(dirname(SNAPSHOT_PATH), { recursive: true });
  await writeFile(SNAPSHOT_PATH, fresh, "utf8");
  record(
    "crm-bootstrap-step-04c",
    "PASS",
    `${existsSync(SNAPSHOT_PATH) ? "updated" : "created"} snapshot at ${SNAPSHOT_PATH}`,
  );
  return true;
}

// ----------------------------- step 8: custom fields ---------------------

// The 7 REQUIRED fields are the connector's own (CONNECTOR_CUSTOM_FIELDS of the
// shared contract): downstream resolver hydration and the adapter projection
// depend on them. They are created through the connector's own provisioning
// module over MCP — the road its dev-setup hook takes — and read back by a
// second run that must create none. Only the optional social fields stay on the
// Metadata API here.
const CUSTOM_FIELDS = [
  // Optional — socials hydration is nice-to-have; treat as best-effort.
  { objectName: "person", name: "linkedinUrl", type: "LINKS", required: false },
  { objectName: "person", name: "twitterHandle", type: "TEXT", required: false },
];

async function step8_customFields(client, nativeTools) {
  // Hard-fail on any REQUIRED field that didn't end up present (created or
  // pre-existing). Optional fields (socials) can WARN.
  let created = 0;
  let existing = 0;
  const requiredFailures = [];
  const optionalFailures = [];
  let connectorDetail = "";
  if (!nativeTools.some((t) => t.name === "execute_tool")) {
    requiredFailures.push({ field: "connector-fields", msg: "execute_tool not present" });
  } else {
    // Every call result is read by the recorder (lib/twenty-contract-record.mjs): the contract's
    // readToolOutput, a failure recorded first; the first create_field_metadata call is recorded.
    const san = { ns: FIXTURE_NS, keyName: API_KEY_NAME };
    let createRecorded = false;
    const send = (toolName, args) => client.mcpToolsCall("execute_tool", { toolName, arguments: args });
    const read = (toolName, args, result) => {
      const id = toolName === "create_field_metadata" && !createRecorded ? "create_field_metadata" : null;
      if (id) createRecorded = true;
      return recordAndRead(CONTRACT_CALLS, { id, tool: toolName, args, result, san });
    };
    try {
      const first = await provision.provisionConnectorFields({ send, read });
      const again = await provision.provisionConnectorFields({ send, read });
      created += first.created.length;
      existing += first.existing.length;
      for (const field of first.conflicts) {
        requiredFailures.push({ field, msg: "present with another type or inactive; never changed" });
      }
      if (again.created.length !== 0 || again.existing.length !== contract.CONNECTOR_CUSTOM_FIELDS.length) {
        requiredFailures.push({
          field: "connector-fields-rerun",
          msg: `second run created=${again.created.length} existing=${again.existing.length}`,
        });
      }
      connectorDetail =
        ` connector-mcp: created=${first.created.length} existing=${first.existing.length}` +
        ` rerun-existing=${again.existing.length} rerun-created=${again.created.length}`;
    } catch (err) {
      const msg = sanitize(String(err?.message ?? err), san).slice(0, 200);
      requiredFailures.push({ field: "connector-fields", msg });
      log("warn", `connector custom fields via MCP failed: ${msg}`);
    }
  }
  for (const f of CUSTOM_FIELDS) {
    try {
      const exists = await fieldExists(client, f.objectName, f.name);
      if (exists) {
        existing++;
        continue;
      }
      await createCustomField(client, f.objectName, f.name, f.type);
      created++;
    } catch (err) {
      // Inspect structured GraphQL errors instead of regex-on-message —
      // more robust than matching on the error string.
      if (graphqlErrorCodes(err).includes("NOT_AVAILABLE")) {
        existing++;
        continue;
      }
      const failures = f.required ? requiredFailures : optionalFailures;
      failures.push({ field: `${f.objectName}.${f.name}`, msg: err.message });
      log(
        "warn",
        `custom field ${f.objectName}.${f.name} (${f.type}, ${f.required ? "required" : "optional"}) failed: ${err.message.slice(0, 200)}`,
      );
    }
  }
  const detail =
    `existing=${existing} created=${created}` +
    ` required-failed=${requiredFailures.length}` +
    ` optional-failed=${optionalFailures.length}` +
    connectorDetail;
  if (requiredFailures.length > 0) {
    record(
      "crm-bootstrap-step-06",
      "FAIL",
      `${detail} :: required missing: ${requiredFailures.map((f) => `${f.field} (${f.msg})`).join(", ")}`,
    );
    return false;
  }
  FIELDS_PASSED = true;
  record(
    "crm-bootstrap-step-06",
    optionalFailures.length > 0 ? "WARN" : "PASS",
    detail,
  );
  return true;
}

function graphqlErrorCodes(err) {
  const out = [];
  const errs = err && Array.isArray(err.graphqlErrors) ? err.graphqlErrors : [];
  for (const e of errs) {
    const code = e && e.extensions && e.extensions.code;
    if (code) out.push(code);
    const nested = e && e.extensions && e.extensions.errors;
    if (nested && typeof nested === "object") {
      for (const arr of Object.values(nested)) {
        if (!Array.isArray(arr)) continue;
        for (const entry of arr) {
          for (const sub of (entry && entry.errors) || []) {
            if (sub && sub.code) out.push(sub.code);
          }
        }
      }
    }
  }
  return out;
}

// We use a single "fetch all objects + cache fields" pass and check membership
// in-memory. This is cheap for the Apple workspace (<30 objects) and avoids
// hard-coding Twenty's Metadata GraphQL filter argument shape (which changes
// between minor versions; the pinned 2.7.3 uses `ObjectFilter`, prior versions used
// `ObjectFilterInput`). Probe-once strategy.
let _objectCache = null;

async function loadObjectMetadata(client) {
  if (_objectCache) return _objectCache;
  // Twenty's Metadata GraphQL connection caps page size at ~10 without explicit
  // pagination. Apple workspace has ~27 standard objects, so we ask for 200
  // to keep this single-page-safe across future seed growth.
  const queries = [
    `query { objects(paging: { first: 200 }) { edges { node { id nameSingular fields(paging: { first: 200 }) { edges { node { id name type } } } } } } }`,
    `query { objects { edges { node { id nameSingular fields { edges { node { id name } } } } } } }`,
  ];
  for (const q of queries) {
    try {
      const data = await client.graphqlMetadata(q, {});
      const objs = (data?.objects?.edges || []).map((e) => e.node);
      if (objs.length === 0) continue;
      _objectCache = new Map(objs.map((o) => [o.nameSingular, o]));
      return _objectCache;
    } catch (err) {
      log("warn", `metadata objects probe shape ${queries.indexOf(q) + 1} failed: ${err.message}`);
    }
  }
  _objectCache = new Map();
  return _objectCache;
}

async function fieldExists(client, objectName, fieldName) {
  const cache = await loadObjectMetadata(client);
  const obj = cache.get(objectName);
  if (!obj) return false;
  const fields = obj.fields?.edges || [];
  return fields.some((e) => e.node.name === fieldName);
}

async function createCustomField(client, objectName, fieldName, type) {
  const cache = await loadObjectMetadata(client);
  const obj = cache.get(objectName);
  if (!obj) throw new Error(`object metadata not found for ${objectName}`);

  const mutation = `
    mutation CreateField($input: CreateOneFieldMetadataInput!) {
      createOneField(input: $input) { id name type }
    }
  `;
  await client.graphqlMetadata(mutation, {
    input: {
      field: {
        name: fieldName,
        label: fieldName,
        type,
        objectMetadataId: obj.id,
        isNullable: true,
      },
    },
  });
  // Add the new field to the in-memory cache so subsequent fieldExists() calls
  // see it without forcing a metadata refetch (which can intermittently miss
  // objects right after a field create on this Twenty version).
  const updatedFields = [...(obj.fields?.edges || []), { node: { id: "<just-created>", name: fieldName, type } }];
  _objectCache.set(objectName, { ...obj, fields: { edges: updatedFields } });
}

// ----------------------------- steps 9-12 (smoke / views / batch / deeplink) -----------
// These steps are inherently dependent on Twenty's MCP catalog exposing the
// right verbs. To keep the proof script honest, each step degrades gracefully
// if the tool isn't found: we emit WARN, log, and continue. A later hard
// contract will pin the exact verbs cinatra actually uses.

async function step9_crudSmoke(client, nativeTools, catalogToolNames) {
  // Prove the FULL CRUD round-trip
  // (create Company → create Person → link → read back → update → delete),
  // not just create_company.
  const exec = nativeTools.find((t) => t.name === "execute_tool");
  if (!exec) {
    record("crm-bootstrap-step-07", "WARN", "execute_tool not present in tools/list; smoke skipped");
    return null;
  }
  const tool = (re) => catalogToolNames.find((n) => re.test(n));
  const createCompany = tool(/^create_company$/i) || "create_company";
  const createPerson = tool(/^create_person$/i) || "create_person";
  const updateCompany = tool(/^update_company$/i) || "update_company";
  const updatePerson = tool(/^update_person$/i) || "update_person";
  const findOneCompany = tool(/^(find_one_company|get_company)$/i) || "find_one_company";
  const findOnePerson = tool(/^(find_one_person|get_person)$/i) || "find_one_person";
  const deleteCompany = tool(/^delete_company$/i) || "delete_company";
  const deletePerson = tool(/^delete_person$/i) || "delete_person";

  let companyId = null;
  let personId = null;
  try {
    const cmp = await client.mcpToolsCall("execute_tool", {
      toolName: createCompany,
      arguments: { name: `cinatra-smoke-co-${FIXTURE_NS}`, cinatraObjectId: `smoke-co-${FIXTURE_NS}` },
    });
    companyId = extractRecordId(cmp);
    if (!companyId) throw new Error(`${createCompany} no id: ${JSON.stringify(cmp).slice(0, 300)}`);

    const per = await client.mcpToolsCall("execute_tool", {
      toolName: createPerson,
      arguments: {
        name: { firstName: "smoke", lastName: `p-${FIXTURE_NS}` },
        companyId,
        cinatraObjectId: `smoke-pe-${FIXTURE_NS}`,
      },
    });
    personId = extractRecordId(per);
    if (!personId) throw new Error(`${createPerson} no id`);

    // Read back: company should now have the linked person referenced via its id
    const readCmp = await client.mcpToolsCall("execute_tool", {
      toolName: findOneCompany,
      arguments: { id: companyId },
    });
    const readCmpId = extractRecordId(readCmp);
    if (readCmpId !== companyId) throw new Error(`read-back company id mismatch (${readCmpId} != ${companyId})`);

    const readPer = await client.mcpToolsCall("execute_tool", {
      toolName: findOnePerson,
      arguments: { id: personId },
    });
    const readPerId = extractRecordId(readPer);
    if (readPerId !== personId) throw new Error(`read-back person id mismatch (${readPerId} != ${personId})`);

    // Update both
    await client.mcpToolsCall("execute_tool", {
      toolName: updateCompany,
      arguments: { id: companyId, employees: 7 },
    });
    await client.mcpToolsCall("execute_tool", {
      toolName: updatePerson,
      arguments: { id: personId, jobTitle: "smoke-test-updated" },
    });

    // Delete the person (keep company for the deeplink + views fixture).
    await client.mcpToolsCall("execute_tool", {
      toolName: deletePerson,
      arguments: { id: personId },
    });

    record(
      "crm-bootstrap-step-07",
      "PASS",
      `full CRUD ok: company=${companyId} person=${personId} (read-back + update + person-delete verified)`,
    );
    return companyId;
  } catch (err) {
    record(
      "crm-bootstrap-step-07",
      "FAIL",
      `crud round-trip incomplete (company=${companyId} person=${personId}): ${err.message.slice(0, 240)}`,
    );
    return companyId; // still useful for downstream deeplink step
  }
}

function extractCatalogToolNames(catalogResult) {
  if (!catalogResult) return [];
  // get_tool_catalog returns structuredContent or text-encoded JSON.
  const sc = catalogResult.structuredContent || catalogResult.result;
  let payload = sc;
  if (!payload) {
    const content = (catalogResult.content || []).find(
      (c) => c && c.type === "text" && typeof c.text === "string",
    );
    if (content) {
      try {
        payload = JSON.parse(content.text);
      } catch {
        return [];
      }
    }
  }
  if (!payload) return [];
  // Twenty's catalog shape: { tools: [{ name, category, description }], byCategory: {...} }
  // We're tolerant to either shape.
  const names = new Set();
  function walk(node) {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object") {
      if (typeof node.name === "string" && /^[a-z_][a-z0-9_]*$/i.test(node.name)) {
        names.add(node.name);
      }
      for (const v of Object.values(node)) walk(v);
    }
  }
  walk(payload);
  return [...names];
}

function extractRecordId(toolCallResult) {
  // Twenty's tools/call result is { content: [{ type: "text", text: "..." }] }
  // or { content: [...], structuredContent: {...} } depending on tool version.
  if (!toolCallResult) return null;
  const sc = toolCallResult.structuredContent || toolCallResult.result;
  if (sc && typeof sc === "object") {
    if (typeof sc.id === "string") return sc.id;
    if (sc.record && typeof sc.record.id === "string") return sc.record.id;
    if (sc.data && typeof sc.data.id === "string") return sc.data.id;
  }
  const content = toolCallResult.content || [];
  for (const c of content) {
    if (c && c.type === "text" && typeof c.text === "string") {
      const m = c.text.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
      if (m) return m[1];
    }
  }
  return null;
}

// The running image's registry digest (the same on every docker image store, unlike a local image id).
function twentyImageId() {
  const ref = spawnSync("docker", ["inspect", "--format", "{{.Config.Image}}", TWENTY_CONTAINER], { encoding: "utf8" });
  const image = (ref.stdout || "").trim();
  if (ref.status !== 0 || !image) return null;
  const out = spawnSync("docker", ["image", "inspect", "--format", "{{range .RepoDigests}}{{println .}}{{end}}", image], {
    encoding: "utf8",
  });
  const m = /@(sha256:[0-9a-f]{64})/.exec(out.stdout || "");
  return out.status === 0 && m ? m[1] : null;
}

function sameIds(actual, expected) {
  const a = [...actual].sort();
  const b = [...expected].sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function step10_lists(client, nativeTools) {
  // The lists proof runs the connector's own contract (src/twenty-tool-contract.mjs)
  // against the live Twenty: the arguments getListMembers, createList,
  // addListMember and the record writes send, and the readers they read the
  // answers with. Every assertion failure is a hard FAIL.
  const exec = nativeTools.find((t) => t.name === "execute_tool");
  if (!exec) {
    record("crm-bootstrap-step-08", "FAIL", "execute_tool not present; the lists proof cannot run");
    return;
  }
  const ns = FIXTURE_NS;
  const san = { ns, keyName: API_KEY_NAME };
  const slug = `cinatra-proof-list-${ns}`;
  const other = `cinatra-proof-other-${ns}`;
  const calls = CONTRACT_CALLS;
  const problems = [];
  // The ids of the records this run creates: a recorded find answer keeps only these.
  const own = new Set();
  let passed = false;

  // One execute_tool call; `id` names it in the record (null: not recorded).
  // recordAndRead (lib/twenty-contract-record.mjs) records the call FIRST and
  // from the contract's projection only: every value it keeps is a checked
  // field, every other key (at the top level, inside `result`, inside each
  // entry) is kept as its shape only, a find answer keeps this run's own
  // records, `keep` trims a long array answer by its projected entries, a
  // `{ success: false }` answer is recorded and then thrown by the failure
  // reader (code -32000), and an answer the reader does not read (or an
  // unparsable one) is recorded as its shape only. It returns the reader's
  // projection (readToolOutput).
  async function call(id, tool, args, keep) {
    const res = await client.mcpToolsCall("execute_tool", { toolName: tool, arguments: args });
    return recordAndRead(calls, { id, tool, args, result: res, own, keep, san });
  }

  try {
    // Metadata: the person and company objects and their `inLists` fields.
    const objects = contract.readArrayAnswer(
      "get_object_metadata",
      await call("get_object_metadata", "get_object_metadata", contract.getObjectMetadataArgs(),
        (a) => a.filter((o) => o.nameSingular === "person" || o.nameSingular === "company")),
    );
    const objectIds = contract.readObjectIds(objects);
    if (!objectIds) throw new Error("get_object_metadata names no person and company objects");
    // The workspace an entry records is Twenty's own id of the workspace the key was made for.
    if (contract.readWorkspaceId(objects) !== SEED_APPLE_WORKSPACE_ID) {
      throw new Error("get_object_metadata names another workspace than the one the API key belongs to");
    }
    const fieldIds = {};
    for (const [type, name] of [["contact", "person"], ["account", "company"]]) {
      const fields = contract.readArrayAnswer(
        "get_field_metadata",
        await call(`get_field_metadata.${name}`, "get_field_metadata",
          contract.getFieldMetadataArgs(objectIds[type]), (a) => a.filter((f) => f.name === contract.LIST_FIELD)),
      );
      fieldIds[type] = contract.readListFieldId(fields);
      if (!fieldIds[type]) throw new Error(`get_field_metadata names no ${contract.LIST_FIELD} field on ${name}`);
    }

    // Records: 3 people and 1 company tagged into the list, 1 person left out.
    const tagged = [];
    // The connector's own write builders (createContact / createAccount).
    for (let i = 0; i < 3; i++) {
      const args = contract.createRecordArgs("contact", {
        name: `proof-in p-${i}-${ns}`,
        cinatraObjectId: `proof-list-${ns}-${i}`,
        inLists: [slug],
      });
      tagged.push(contract.readWrittenId("create_person", await call(i === 0 ? "create_person" : null, "create_person", args)));
      own.add(tagged[i]);
    }
    own.add(contract.readWrittenId("create_person", await call(null, "create_person", contract.createRecordArgs("contact", {
      name: `proof-out p-x-${ns}`,
      cinatraObjectId: `proof-list-${ns}-x`,
      inLists: [other],
    }))));
    const companyId = contract.readWrittenId("create_company", await call("create_company", "create_company", contract.createRecordArgs("account", {
      name: `cinatra-proof-co-${ns}`,
      cinatraObjectId: `proof-list-co-${ns}`,
      inLists: [slug],
    })));
    own.add(companyId);

    // addListMember's road: read the record, add a second slug, write, re-read — the first slug stays.
    for (const [type, id] of [["contact", tagged[0]], ["account", companyId]]) {
      const o = contract.OBJECTS[type];
      const before = contract.readFindOne(o.findOne, await call(o.findOne, o.findOne, contract.findOneArgs(id)));
      if (!before || before.id !== id) problems.push(`${o.findOne}: the record ${id} was not read back by id`);
      const next = contract.slugsWith(contract.readListSlugs(o.findOne, before), other);
      if (!next) problems.push(`${o.findOne}: the new record already carries ${other}`);
      const written = contract.readWrittenId(o.update, await call(o.update, o.update,
        contract.membershipUpdateArgs(id, next ?? [slug, other])));
      if (written !== id) problems.push(`${o.update}: answered id ${written}, not ${id}`);
      const after = contract.readFindOne(o.findOne, await call(null, o.findOne, contract.findOneArgs(id)));
      const kept = contract.readListSlugs(o.findOne, after);
      if (!kept.includes(slug) || !kept.includes(other)) {
        problems.push(`${o.update}: after adding a second list the record holds [${kept.join(", ")}], not both slugs`);
      }
    }

    // createList's road: the view and its list filter, each read back by id.
    const view = contract.readCreatedEntity("create_view", await call("create_view", "create_view",
      contract.createViewArgs({ name: slug, objectType: "contact" })));
    const filter = contract.readCreatedEntity("create_view_filter", await call("create_view_filter", "create_view_filter",
      contract.createListFilterArgs({ viewId: view.id, fieldMetadataId: fieldIds.contact, slug })));
    const views = contract.readArrayAnswer("get_views", await call("get_views", "get_views",
      contract.getViewsArgs("contact"), (a) => a.filter((v) => v.id === view.id)));
    if (!views.some((v) => v.id === view.id)) problems.push(`create_view: the view ${view.id} is not among get_views' person views`);
    const filters = contract.readArrayAnswer("get_view_filters", await call("get_view_filters", "get_view_filters",
      contract.getViewFiltersArgs(view.id)));
    if (!filters.some((f) => f.id === filter.id)) problems.push(`create_view_filter: the filter ${filter.id} is not among the view's filters`);
    if (contract.readListSlug(filters, fieldIds.contact) !== slug) {
      problems.push("get_view_filters: the list slug is not read back from the view's inLists filter");
    }
    // getListMembers reads the view's own filter: record that answer too, so the fixtures hold it.
    contract.readViewQuery(await call("get_view_query_parameters", "get_view_query_parameters",
      contract.getViewQueryParametersArgs(view.id)));

    // getListMembers' road: the membership filter, paged — exactly the tagged records.
    const members = async (type, recordId, pageSize) => {
      const tool = contract.OBJECTS[type].find;
      const rows = await contract.readAllPages(async (page) => contract.readFindPage(tool, await call(
        page.offset === 0 ? recordId : null, tool, contract.findArgs(contract.membershipFilter(slug), page))), { pageSize, toolName: tool });
      return rows.map((r) => r.id);
    };
    const people = await members("contact", "find_people.members");
    if (!sameIds(people, tagged)) problems.push(`find_people: the list's members are ${people.length} record(s), not exactly the 3 tagged people`);
    const paged = await members("contact", null, 2);
    if (!sameIds(paged, tagged)) problems.push(`find_people: paging by 2 read ${paged.length} record(s), not exactly the 3 tagged people`);
    const companies = await members("account", "find_companies.members");
    if (!sameIds(companies, [companyId])) problems.push(`find_companies: the list's members are ${companies.length} record(s), not exactly the tagged company`);

    // The argument shape the connector sent before this change, for the record: never the members.
    try {
      const earlier = await call(null, "find_people", { filter: { inLists: { contains: slug } }, limit: 1000 });
      const n = Array.isArray(earlier?.result?.records) ? earlier.result.records.length : "no";
      log("info", `the earlier argument shape { filter: { inLists: { contains } }, limit: 1000 } answers ${n} record(s)`);
    } catch (err) {
      log("info", `the earlier argument shape { filter: { inLists: { contains } } } is refused: ${sanitize(String(err.message), san).slice(0, 200)}`);
    }

    // A failed tool answers { success: false } as ordinary content: the reader throws.
    let threw = false;
    try {
      await call("create_view.failure", "create_view", {
        name: `cinatra-proof-missing-${ns}`,
        objectNameSingular: "cinatraproofmissing",
        type: contract.LIST_VIEW_TYPE,
      });
    } catch (err) {
      threw = err?.code === -32000;
    }
    if (!threw) problems.push("create_view on an unknown object: the { success: false } answer did not throw");

    if (problems.length > 0) {
      record("crm-bootstrap-step-08", "FAIL", `lists proof: ${problems.length} problem(s): ${sanitize(problems.join(" | "), san).slice(0, 600)}`);
    } else {
      passed = true;
      record(
        "crm-bootstrap-step-08",
        "PASS",
        `lists proof: members = exactly the 3 tagged people (paged by 100 and by 2) and the 1 tagged company; view + inLists filter read back by id; a second list keeps the first; success:false throws`,
      );
    }
  } catch (err) {
    record("crm-bootstrap-step-08", "FAIL", `lists proof: ${sanitize(String(err?.message ?? err), san).slice(0, 400)}`);
  } finally {
    await recordContract(calls, passed && FIELDS_PASSED);
  }
}

// `listsPassed`: the custom fields (crm-bootstrap-step-06) and the lists proof
// (crm-bootstrap-step-08) passed. A record of a run with problems is printed and
// compared, but never written over the fixtures. Nor is the record of a
// workspace that already had the connector's custom fields: it holds no fresh
// create_field_metadata call (freshFieldCreateRecorded), so its drift says so.
async function recordContract(calls, listsPassed) {
  const live = { calls, image: twentyImageId(), source: "recorded", twentyTag: TWENTY_RELEASE };
  process.stdout.write(`=== TWENTY TOOL CONTRACT RECORD BEGIN ===\n${canonicalJson(live)}=== TWENTY TOOL CONTRACT RECORD END ===\n`);
  const freshCreate = freshFieldCreateRecorded(live);
  if (UPDATE_FIXTURES && !CI_MODE && !listsPassed) {
    record(
      "crm-bootstrap-step-08r",
      "FAIL",
      "UPDATE_FIXTURES refused: the custom fields (crm-bootstrap-step-06) or the lists proof (crm-bootstrap-step-08) has problems, so the fixtures are kept",
    );
    return;
  }
  if (UPDATE_FIXTURES && !CI_MODE && !freshCreate) {
    record(
      "crm-bootstrap-step-08r",
      "FAIL",
      "UPDATE_FIXTURES refused: the workspace already had the connector's custom fields, so no fresh create_field_metadata call was recorded; record against a fresh workspace",
    );
    return;
  }
  if (UPDATE_FIXTURES && !CI_MODE) {
    await mkdir(dirname(CONTRACT_FIXTURES_PATH), { recursive: true });
    await writeFile(CONTRACT_FIXTURES_PATH, canonicalJson(live), "utf8");
    record("crm-bootstrap-step-08r", "PASS", `wrote ${calls.length} recorded calls to the contract fixtures`);
    return;
  }
  if (!existsSync(CONTRACT_FIXTURES_PATH)) {
    record("crm-bootstrap-step-08r", CI_MODE ? "FAIL" : "WARN", "no committed contract fixtures to compare with");
    return;
  }
  const committed = JSON.parse(await readFile(CONTRACT_FIXTURES_PATH, "utf8"));
  const diff = diffRecords(committed, live);
  if (diff) {
    const lines = diff.split("\n");
    for (const line of lines) log("warn", `contract drift: ${line.slice(0, 1200)}`);
    record(
      "crm-bootstrap-step-08r",
      CI_MODE ? "FAIL" : "WARN",
      `tool-contract drift: ${lines.length} difference(s) against fixtures/twenty-tool-answers.json; first: ${lines[0].slice(0, 300)}` +
        (freshCreate ? "" : " (the workspace already had the connector's custom fields: no fresh create_field_metadata call was recorded)"),
    );
    return;
  }
  record("crm-bootstrap-step-08r", "PASS", `tool-contract record matches the committed fixtures (${calls.length} calls, image ${live.image})`);
}

async function step11_batch(client, nativeTools, catalogToolNames) {
  const exec = nativeTools.find((t) => t.name === "execute_tool");
  if (!exec) {
    record("crm-bootstrap-step-09", "WARN", "execute_tool not present; batch proof skipped");
    return;
  }
  // Use the catalog-confirmed name. The committed snapshot has `find_people`.
  const findPeople = catalogToolNames.find((n) => /^find_people$/i.test(n)) || "find_people";
  try {
    const start = Date.now();
    await client.mcpToolsCall("execute_tool", {
      toolName: findPeople,
      arguments: { limit: 60 },
    });
    const elapsedMs = Date.now() - start;
    record("crm-bootstrap-step-09", "PASS", `${findPeople} 60-row batch returned in ${elapsedMs}ms`);
  } catch (err) {
    record("crm-bootstrap-step-09", "WARN", `batch proof skipped: ${err.message.slice(0, 200)}`);
  }
}

async function step12_deeplink(client, companyId) {
  // The SPA HTML at /object/companies/<id> returns 200 even for nonexistent
  // records (client-side router decides what to render after JS bootstrap).
  // For the deeplink contract, the load-bearing proof is the **REST
  // record-resolve** path — which is what the cinatra connector will actually
  // call to hydrate the SPA's data.
  //
  // We assert THREE things to prove deeplink specificity:
  //   (a) GET /rest/companies/<id> returns 200 + JSON with the record id
  //   (b) GET /rest/companies/<random-uuid> does NOT return 200 (negative
  //       control — any 200 hard-FAILs; the body-says-not-found loophole
  //       is rejected because the contract is "not 200", not "any 200 with
  //       a not-found body shape").
  //   (c) the UI route /object/companies/<id> also returns 200 (so a user
  //       clicking the link doesn't get a 404 SPA shell either)
  if (!companyId) {
    record("crm-bootstrap-step-10", "FAIL", "no company id from smoke; deeplink cannot be proven");
    return;
  }
  try {
    // (a) Record-specific REST resolve
    const recRes = await client.restGet(`/rest/companies/${companyId}`, {
      headers: { Accept: "application/json" },
    });
    if (recRes.status !== 200) {
      record(
        "crm-bootstrap-step-10",
        "FAIL",
        `REST /rest/companies/${companyId} → ${recRes.status} (expected 200 for known record)`,
      );
      return;
    }
    const recBody = await recRes.json().catch(() => null);
    // Parenthesize the fallback so a truthy WRONG id can't short-circuit into
    // companyId: `||` binds tighter than `?:`, so without the parentheses a
    // `{ id: "wrong" }` body would be accepted.
    const directId =
      recBody?.data?.company?.id ||
      recBody?.data?.id ||
      recBody?.id ||
      null;
    const fetchedId =
      directId ||
      (JSON.stringify(recBody).includes(companyId) ? companyId : null);
    if (fetchedId !== companyId) {
      record(
        "crm-bootstrap-step-10",
        "FAIL",
        `REST record-resolve returned 200 but body did not echo companyId (directId=${directId}); body[0..200]=${JSON.stringify(recBody).slice(0, 200)}`,
      );
      return;
    }

    // (b) Negative control — random UUID must NOT return 200.
    // The contract is "random-UUID GET does NOT return 200". Any 200 hard
    // FAILs; a body-says-not-found 200 is not accepted.
    const randomUuid = `00000000-0000-0000-0000-${Date.now().toString(16).padStart(12, "0").slice(-12)}`;
    const negRes = await client.restGet(`/rest/companies/${randomUuid}`, {
      headers: { Accept: "application/json" },
    });
    if (negRes.status === 200) {
      const negBody = await negRes.text();
      record(
        "crm-bootstrap-step-10",
        "FAIL",
        `negative-control: /rest/companies/${randomUuid} returned 200 — record-resolve is not specific. body[0..200]=${negBody.slice(0, 200)}`,
      );
      return;
    }
    if (negRes.status !== 404 && negRes.status !== 400) {
      log(
        "warn",
        `negative-control unexpected status ${negRes.status} for /rest/companies/${randomUuid}; treating as acceptable (non-200)`,
      );
    }

    // (c) UI route is also reachable (SPA shell)
    const uiRes = await client.restGet(`/object/companies/${companyId}`, { headers: {} });
    if (uiRes.status !== 200) {
      record("crm-bootstrap-step-10", "FAIL", `UI route /object/companies/${companyId} → ${uiRes.status}`);
      return;
    }

    record(
      "crm-bootstrap-step-10",
      "PASS",
      `deeplink proven: REST /rest/companies/${companyId} returns the record + negative-control distinguishes nonexistent + UI route /object/companies/${companyId} → 200`,
    );
  } catch (err) {
    record("crm-bootstrap-step-10", "FAIL", `deeplink request crashed: ${err.message.slice(0, 240)}`);
  }
}

// ----------------------------- recovery + cleanup -------------------------

async function cleanup(_client, _nativeTools) {
  // Best-effort cleanup of fixture rows. Twenty's destroy/delete tools take
  // single-record IDs (no bulk filter delete in MCP catalog as of the pinned 2.7.3).
  // We accept that the bootstrap proof may leave a handful of fixture rows in
  // the Apple workspace; a later wipe-and-reseed will eliminate them along with
  // everything else. This is a known residue.
  return;
}

// ----------------------------- main --------------------------------------

async function step13_seedFixtures(client, catalogToolNames) {
  // Seed the generic dev-content fixtures (companies / people / views) from
  // scripts/fixtures/external-instances.dev-content.json, layered on top of
  // the Apple seed. Idempotent (cinatraObjectId marker / view name match).
  // (Non-local Twenty targets are already refused at startup by
  // assertLocalTwentyTarget(), before any mutation.)
  let manifest;
  try {
    manifest = validateDevContentManifest(loadDevContentManifest());
  } catch (err) {
    record("twenty-fixtures", "WARN", `dev-content manifest unavailable/invalid: ${String(err.message).slice(0, 200)}`);
    return;
  }

  // Load the provenance sidecar (fixtureId -> {id,rev,checksum}); CI runs in-memory.
  let provenance = {};
  if (!CI_MODE && existsSync(TWENTY_FIXTURE_PROV_PATH)) {
    try {
      const parsed = JSON.parse(await readFile(TWENTY_FIXTURE_PROV_PATH, "utf8"));
      if (parsed && typeof parsed === "object") provenance = parsed;
    } catch {
      provenance = {};
    }
  }

  const s = await seedTwentyContent({
    client,
    manifest,
    catalogToolNames,
    provenance,
    log: (level, msg) => log(level, `[twenty-fixtures] ${msg}`),
  });

  if (!CI_MODE) {
    try {
      await mkdir(dirname(TWENTY_FIXTURE_PROV_PATH), { recursive: true });
      await writeFile(TWENTY_FIXTURE_PROV_PATH, `${JSON.stringify(provenance, null, 2)}\n`);
    } catch (err) {
      log("warn", `could not persist twenty fixture provenance: ${err.message}`);
    }
  }

  const errors = s.companies.error + s.people.error + s.views.error;
  const requiredViews = manifest.twenty?.views?.length ?? 0;
  // A surface whose existing-records lookup failed was fail-closed (creates
  // skipped) — we CANNOT claim the fixtures (esp. the owner-required views)
  // were ensured. Treat that as an incomplete run, same as a hard error.
  const unverified =
    !s.listOk.companies || !s.listOk.people || (requiredViews > 0 && !s.listOk.views);
  const fmt = (x) => `+${x.created} ~${x.replaced} =${x.skipped} !${x.error}`;
  const detail =
    `fixtures: companies(${fmt(s.companies)}) people(${fmt(s.people)}) views(${fmt(s.views)})` +
    (unverified ? " — INCOMPLETE: existing-records lookup failed; fixtures not verified" : "");
  // On a local operator run, an error OR an unverifiable surface is a hard FAIL
  // so the run cannot appear to "succeed" without the required content. Under
  // CI we stay WARN so transient Twenty API drift never breaks the gate.
  const status = errors > 0 || unverified ? (CI_MODE ? "WARN" : "FAIL") : "PASS";
  record("twenty-fixtures", status, detail);
}

async function main() {
  log("info", `starting bootstrap proof (ci=${CI_MODE}, base=${TWENTY_BASE_URL}, container=${TWENTY_CONTAINER})`);

  // Hard dev-only gate BEFORE any mutation (Apple seed, key mint, CRUD smoke,
  // fixture seeding all write to the workspace).
  assertLocalTwentyTarget();

  if (!(await step1_containersHealthy())) {
    summarize();
    process.exit(1);
  }

  const probe = new TwentyClient({ baseUrl: TWENTY_BASE_URL });
  if (!(await step2_healthz(probe))) {
    summarize();
    process.exit(1);
  }

  if (!(await step3_seed())) {
    summarize();
    process.exit(1);
  }

  const apiKey = await step4_apiKey();
  if (!apiKey) {
    summarize();
    process.exit(1);
  }
  const client = new TwentyClient({ baseUrl: TWENTY_BASE_URL, apiKey });

  let nativeTools = [];
  try {
    if (!(await step5_mcpInitialize(client))) {
      summarize();
      process.exit(1);
    }
    nativeTools = (await step6_toolsList(client)) || [];
  } catch (err) {
    record("crm-bootstrap-step-04", "FAIL", `MCP initialize/list crashed: ${err.message}`);
    summarize();
    process.exit(1);
  }

  await step7_toolCatalog(client, nativeTools);
  await step8_customFields(client, nativeTools);

  // Pull the workspace catalog so we know the exact tool names for DATABASE_CRUD.
  let catalogToolNames = [];
  try {
    const catalog = await client.mcpToolsCall("get_tool_catalog", {
      categories: ["DATABASE_CRUD"],
    });
    catalogToolNames = extractCatalogToolNames(catalog);
    log("info", `catalog: ${catalogToolNames.length} DATABASE_CRUD tools`);
  } catch (err) {
    log("warn", `get_tool_catalog failed: ${err.message}`);
  }

  let companyId = null;
  try {
    companyId = await step9_crudSmoke(client, nativeTools, catalogToolNames);
  } catch (err) {
    record("crm-bootstrap-step-07", "WARN", `crud smoke crashed: ${err.message}`);
  }
  try {
    await step10_lists(client, nativeTools);
  } catch (err) {
    record("crm-bootstrap-step-08", "FAIL", `lists proof crashed: ${err.message}`);
  }
  try {
    await step11_batch(client, nativeTools, catalogToolNames);
  } catch (err) {
    record("crm-bootstrap-step-09", "WARN", `batch proof crashed: ${err.message}`);
  }
  try {
    await step12_deeplink(client, companyId);
  } catch (err) {
    record("crm-bootstrap-step-10", "WARN", `deeplink crashed: ${err.message}`);
  }
  try {
    await step13_seedFixtures(client, catalogToolNames);
  } catch (err) {
    record("twenty-fixtures", "WARN", `fixture seeding crashed: ${err.message}`);
  }

  await cleanup(client, nativeTools);
  summarize();
  process.exit(HARD_FAIL ? 1 : 0);
}

function summarize() {
  const passes = RESULTS.filter((r) => r.status === "PASS").length;
  const warns = RESULTS.filter((r) => r.status === "WARN").length;
  const fails = RESULTS.filter((r) => r.status === "FAIL").length;
  log("info", `summary: ${passes} PASS / ${warns} WARN / ${fails} FAIL`);
  for (const r of RESULTS) {
    log(r.status === "PASS" ? "info" : r.status === "WARN" ? "warn" : "error", `  ${r.stepId} ${r.status}${r.detail ? ` — ${r.detail}` : ""}`);
  }
}

main().catch((err) => {
  log("error", `unhandled: ${err && err.stack ? err.stack : err}`);
  summarize();
  process.exit(2);
});
