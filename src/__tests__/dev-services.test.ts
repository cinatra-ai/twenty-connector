// The development hook finds Twenty by a fixed container name and port. The
// compose file in dev-services/ must bring up exactly those by default, on the
// server, must run the pinned images, and must publish nothing beyond the
// loopback interface.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { LOCAL_TWENTY } from "../dev-setup";

type Port =
  | string
  | number
  | { host_ip?: string; published?: string | number; target?: number; protocol?: string; mode?: string };
type Service = {
  image?: string;
  container_name?: string;
  network_mode?: string;
  extends?: unknown;
  ports?: Port[];
};

// Merge keys on: Compose resolves `<<`, so a port that arrives through one counts.
const file = parse(readFileSync(join(__dirname, "../../dev-services/compose.yml"), "utf8"), { merge: true }) as {
  include?: unknown;
  services: Record<string, Service>;
};
const { services } = file;

/** A value with every `${NAME:-default}` replaced by its default. */
const byDefault = (value: unknown): string => String(value).replace(/\$\{[A-Z_]+:-([^}]*)\}/g, "$1");

/** One published port as `host address:host port:container port`, in every form Compose accepts. */
const address = (port: Port): string => {
  if (typeof port !== "object") return byDefault(port);
  const protocol = port.protocol && port.protocol !== "tcp" ? `/${port.protocol}` : "";
  const mode = port.mode && port.mode !== "ingress" ? ` mode ${port.mode}` : "";
  return `${byDefault(port.host_ip ?? "")}:${byDefault(port.published ?? "")}:${port.target}${protocol}${mode}`;
};

/** Docker pulls by digest, so the digest decides what runs. */
const TWENTY =
  "twentycrm/twenty:v2.7.3@sha256:4207fe56527e21c0e0ab6602bb1c6be7d001396001a38a94045291de4abc6da8"; // release tag
const IMAGES = {
  "twenty-db": "postgres:16@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084",
  "twenty-redis": "redis:7@sha256:19f8c410eb398a34e767a57c9fd37cb9fb6e8c7b34439db8e8b856d861c10669",
  "twenty-server": TWENTY,
  "twenty-worker": TWENTY,
};

describe("dev-services/compose.yml", () => {
  it("is complete in itself: no include and no extends", () => {
    expect(file.include).toBeUndefined();
    for (const [name, s] of Object.entries(services)) expect(s.extends, name).toBeUndefined();
  });

  it("gives the server the container name the development hook looks for", () => {
    expect(byDefault(services["twenty-server"].container_name)).toBe(LOCAL_TWENTY.containerName);
  });

  it("gives the server the port the development hook looks for", () => {
    const { port } = new URL(LOCAL_TWENTY.serverUrl);
    const published = services["twenty-server"].ports?.map((p) => address(p).split(":").slice(-2).join(":"));
    expect(published).toEqual([`${port}:3000`]);
  });

  it("starts the pinned images", () => {
    const images = Object.fromEntries(Object.entries(services).map(([name, s]) => [name, byDefault(s.image)]));
    expect(images).toEqual(IMAGES);
  });

  it("publishes only the known ports, on the loopback interface", () => {
    const published = Object.entries(services).flatMap(([name, s]) => (s.ports ?? []).map((p) => [name, address(p)]));
    expect(published).toEqual([
      ["twenty-db", "127.0.0.1:5532:5432"],
      ["twenty-redis", "127.0.0.1:6479:6379"],
      ["twenty-server", "127.0.0.1:3300:3000"],
    ]);
    for (const [name, s] of Object.entries(services)) expect(s.network_mode, name).toBeUndefined();
  });
});
