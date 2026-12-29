// The development hook finds Twenty by a container name and a port. The compose
// file in cinatra/dev/services/ must bring up exactly those, by default and with
// another prefix and port, on the server, must run the pinned images, and must publish nothing beyond the
// loopback interface.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { LOCAL_TWENTY } from "../dev-setup";

type Port =
  | string
  | number
  | { host_ip?: string; published?: string | number; target?: string | number; protocol?: string };
type Service = {
  image?: string;
  container_name?: string;
  network_mode?: string;
  extends?: unknown;
  ports?: Port[];
};

const composePath = "./cinatra/dev/services/compose.yml";
const root = join(__dirname, "../..");

// Merge keys on: Compose resolves `<<`, so a port that arrives through one counts.
const file = parse(readFileSync(join(root, composePath), "utf8"), { merge: true }) as {
  include?: unknown;
  services: Record<string, Service>;
};
const { services } = file;

/** A value with every `${NAME:-default}` and `${NAME-default}` replaced by its default. */
const byDefault = (value: unknown): string =>
  String(value ?? "").replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}/g, "$1");

/**
 * One published port in one spelling, whichever form the file uses: quoted or
 * not, short or long, with TCP named or left out. A port without a host address
 * is open on every interface. `mode` has no effect outside a swarm, so it is
 * not read.
 */
const mapping = (port: Port): string => {
  let ip: string;
  let published: string;
  let target: string;
  let protocol: string;
  if (typeof port === "object") {
    ip = byDefault(port.host_ip);
    published = byDefault(port.published);
    target = byDefault(port.target);
    protocol = byDefault(port.protocol);
  } else {
    // [[host address:]host port:]container port[/protocol]; an IPv6 address stands in brackets.
    const [address = "", named = ""] = byDefault(port).split("/");
    const parts = address.split(":");
    protocol = named;
    target = parts.pop() ?? "";
    published = parts.pop() ?? "";
    ip = parts.join(":").replace(/^\[|\]$/g, "");
  }
  return `${ip || "every interface"} ${published || "any port"} -> ${target}/${protocol.toLowerCase() || "tcp"}`;
};

/** The published ports of a service, without order and without repeats. */
const mappings = (service: Service): string[] => [...new Set((service.ports ?? []).map(mapping))].sort();

/** An image name without the parts Docker adds itself. */
const image = (service: Service): string => byDefault(service.image).replace(/^docker\.io\//, "").replace(/^library\//, "");

/** Docker pulls by digest, so the digest decides what runs. */
const TWENTY =
  "twentycrm/twenty:v2.7.3@sha256:4207fe56527e21c0e0ab6602bb1c6be7d001396001a38a94045291de4abc6da8"; // release tag
const IMAGES = {
  "twenty-db": "postgres:16@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084",
  "twenty-redis": "redis:7@sha256:19f8c410eb398a34e767a57c9fd37cb9fb6e8c7b34439db8e8b856d861c10669",
  "twenty-server": TWENTY,
  "twenty-worker": TWENTY,
};

describe("cinatra/dev/services/compose.yml", () => {
  it("is the file the manifest declares, so Cinatra's demo setup starts it", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(manifest.cinatra.devServices).toBe(composePath);
  });

  it("is complete in itself: no include and no extends", () => {
    expect(file.include).toBeUndefined();
    for (const [name, s] of Object.entries(services)) expect(s.extends, name).toBeUndefined();
  });

  it("gives the server the container name the development hook looks for", () => {
    expect(byDefault(services["twenty-server"].container_name)).toBe(LOCAL_TWENTY.containerName);
  });

  it("gives the server the port the development hook looks for", () => {
    const { port } = new URL(LOCAL_TWENTY.serverUrl);
    expect(mappings(services["twenty-server"]).join("\n")).toContain(` ${port} -> 3000/tcp`);
  });

  it("takes the prefix from the variable the manifest declares, and one port for the server and the address it reports", () => {
    const given: Record<string, string> = {
      CINATRA_EXT_CINATRA_HAI_STWENTY_HCONNECTOR__DEV_CONTAINER_PREFIX: "cinatra-other",
      TWENTY_DEV_HTTP_PORT: "9330",
    };
    const resolved = (value: unknown): string =>
      String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*):-([^}]*)\}/g, (_, name, usual) => given[name] ?? usual);

    expect(Object.fromEntries(Object.entries(services).map(([name, s]) => [name, resolved(s.container_name)]))).toEqual({
      "twenty-db": "cinatra-other-db-1",
      "twenty-redis": "cinatra-other-redis-1",
      "twenty-server": "cinatra-other-1",
      "twenty-worker": "cinatra-other-worker-1",
    });
    // The test below holds every port to this machine; here only the number changes.
    expect(services["twenty-server"].ports?.map((port) => mapping(resolved(port)))).toEqual([
      mappings(services["twenty-server"])[0].replace("3300", "9330"),
    ]);
    for (const name of ["twenty-server", "twenty-worker"]) {
      const { environment } = services[name] as { environment?: Record<string, string> };
      expect(resolved(environment?.SERVER_URL), name).toBe("http://localhost:9330");
    }
  });

  it("starts the pinned images", () => {
    const images = Object.fromEntries(Object.entries(services).map(([name, s]) => [name, image(s)]));
    expect(images).toEqual(IMAGES);
  });

  // Only the IPv4 loopback address passes. `::1` is loopback too, but clients
  // that dial 127.0.0.1 would not reach it, so it is refused.
  it("publishes only the known ports, on 127.0.0.1", () => {
    const published = Object.fromEntries(
      Object.entries(services).flatMap(([name, s]) => (mappings(s).length > 0 ? [[name, mappings(s)]] : [])),
    );
    expect(published).toEqual({
      "twenty-db": ["127.0.0.1 5532 -> 5432/tcp"],
      "twenty-redis": ["127.0.0.1 6479 -> 6379/tcp"],
      "twenty-server": ["127.0.0.1 3300 -> 3000/tcp"],
    });
    // A service on the network of the host needs no port mapping to be reachable.
    for (const [name, s] of Object.entries(services)) expect(byDefault(s.network_mode), name).not.toBe("host");
  });
});
