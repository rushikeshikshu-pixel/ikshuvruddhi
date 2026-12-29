import { describe, expect, it } from "vitest";
import { cleanupExpired, handleRequest } from "../src/index";
import { convertDeereBoundary } from "../src/boundaries";
import { decryptSecret } from "../src/crypto";
import type { AppEnv } from "../src/types";
import { MemoryD1 } from "./d1";

const KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
const STAFF = "staff-secret-value-32bytes-long!!";

function env(db = new MemoryD1(), overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    DB: db as unknown as D1Database,
    PUBLIC_ORIGIN: "https://ikshuintelligence.com",
    REDIRECT_URI: "https://ikshuintelligence.com/callback",
    DEERE_CLIENT_ID: "deere-client",
    DEERE_ENVIRONMENT: "production",
    DEERE_CLIENT_SECRET: "deere-secret",
    CNH_CLIENT_ID: "cnh-client",
    CNH_ENVIRONMENT: "production",
    CNH_CONNECTION: "PROD-ADFS-CONN",
    CNH_CLIENT_SECRET: "cnh-secret",
    CNH_SUBSCRIPTION_KEY: "cnh-sub",
    TOKEN_ENCRYPTION_KEY: KEY,
    STAFF_API_SECRET: STAFF,
    ...overrides,
  };
}

function cookieFrom(response: Response): string {
  return (response.headers.get("Set-Cookie") || "").split(";")[0];
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  };
}

function staffHeaders(secret = STAFF): HeadersInit {
  return { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };
}

async function createMill(appEnv: AppEnv, name = "Usina Exemplo") {
  const response = await handleRequest(
    new Request("https://ikshuintelligence.com/connect/staff/mills", {
      method: "POST",
      headers: staffHeaders(),
      body: JSON.stringify({ name }),
    }),
    appEnv,
  );
  return response.json() as Promise<{ mill: { id: string }; inviteUrl: string }>;
}

function deereMock(options: { orgs?: Record<string, unknown>[]; refreshStatus?: number; fieldPages?: number } = {}) {
  const orgs = options.orgs || [
    { id: "11", name: "Mill Org", links: [{ rel: "manage_connections", uri: "https://connections.deere.com/x" }] },
  ];
  let refreshCount = 0;
  const fetchMock = mockFetch(async (url, init) => {
    if (url.includes("/token")) {
      const body = String(init?.body || "");
      if (body.includes("grant_type=refresh_token")) {
        refreshCount += 1;
        if (options.refreshStatus) return new Response("no", { status: options.refreshStatus });
        return Response.json({ access_token: "mill-access-2", refresh_token: "mill-refresh-2", expires_in: 3600 });
      }
      return Response.json({ access_token: "mill-access", refresh_token: "mill-refresh", expires_in: 3600 });
    }
    if (url.includes("/revoke")) return Response.json({ revoked: true });
    if (url.includes("/organizations?") || url.endsWith("/organizations")) {
      return Response.json({ total: orgs.length, values: orgs, links: [] });
    }
    if (url.includes("/fields")) {
      const pages = options.fieldPages || 1;
      const page = url.includes("pageOffset=") ? Number(new URL(url).searchParams.get("pageOffset") || "0") / 100 : 0;
      const next =
        page + 1 < pages
          ? [{ rel: "nextPage", uri: `https://partnerapi.deere.com/platform/organizations/11/fields?itemLimit=100&pageOffset=${(page + 1) * 100}` }]
          : [];
      const values =
        pages === 1
          ? [
              { id: "f1", name: "Field 1", farms: { farms: [{ name: "Fazenda" }] } },
              { id: "f2", name: "Field 2", farms: { farms: [{ name: "Fazenda" }] } },
            ]
          : [{ id: `f${page + 1}`, name: `Field ${page + 1}`, farms: { farms: [{ name: "Fazenda" }] } }];
      return Response.json({
        total: pages === 1 ? 2 : pages,
        values,
        links: next,
      });
    }
    if (url.includes("/boundaries")) {
      return Response.json({
        total: 1,
        values: [
          {
            id: "b1",
            active: true,
            area: { valueAsDouble: 10, unit: "ha" },
            multipolygons: [
              {
                rings: [
                  {
                    type: "exterior",
                    passable: false,
                    points: [
                      { lat: -21.32, lon: -48.06 },
                      { lat: -21.32, lon: -48.05 },
                      { lat: -21.33, lon: -48.05 },
                      { lat: -21.32, lon: -48.06 },
                    ],
                  },
                ],
              },
            ],
            links: [{ rel: "field", uri: "https://partnerapi.deere.com/platform/organizations/11/fields/f1" }],
          },
        ],
        links: [],
      });
    }
    return new Response("missing", { status: 404 });
  });
  return { fetchMock, refreshCount: () => refreshCount };
}

async function connectMill(appEnv: AppEnv, inviteUrl: string, fetchMock: typeof fetch) {
  const invite = new URL(inviteUrl).searchParams.get("invite") || "";
  const started = await handleRequest(
    new Request(`https://ikshuintelligence.com/connect/mill/start?invite=${encodeURIComponent(invite)}&lang=pt`),
    appEnv,
  );
  const cookie = cookieFrom(started);
  const state = new URL(started.headers.get("Location") || "").searchParams.get("state") || "";
  const callback = await handleRequest(
    new Request(`https://ikshuintelligence.com/callback?code=mill-code&state=${state}`, { headers: { Cookie: cookie } }),
    appEnv,
    fetchMock,
  );
  return { cookie, callback, invite };
}

describe("staff API auth", () => {
  it("is disabled when the secret is unset and never returns tokens", async () => {
    const disabled = env(new MemoryD1(), { STAFF_API_SECRET: "" });
    const missing = await handleRequest(new Request("https://ikshuintelligence.com/connect/staff/mills"), disabled);
    expect(missing.status).toBe(404);
    const appEnv = env();
    const denied = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/staff/mills", { headers: { Authorization: "Bearer wrong" } }),
      appEnv,
    );
    expect(denied.status).toBe(401);
    const created = await createMill(appEnv);
    expect(JSON.stringify(created)).not.toMatch(/access_token|refresh_token|mill-access/);
  });
});

describe("mill invites and isolation", () => {
  it("shows Portuguese durable-access copy and consumes an invite once", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const invite = new URL(created.inviteUrl).searchParams.get("invite") || "";
    const page = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/mill?invite=${encodeURIComponent(invite)}&lang=pt`),
      appEnv,
    );
    const html = await page.text();
    expect(html).toContain("até a conexão ser desconectada");
    expect(html).toContain("somente leitura");
    const english = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/mill?invite=${encodeURIComponent(invite)}&lang=en`),
      appEnv,
    );
    expect(await english.text()).toContain("until the connection is disconnected");

    const { fetchMock } = deereMock();
    const first = await connectMill(appEnv, created.inviteUrl, fetchMock);
    expect(first.callback.status).toBe(200);
    expect(db.millConnections.size).toBe(1);
    const stored = [...db.millConnections.values()][0];
    expect(String(stored.access_token_enc)).not.toContain("mill-access");
    expect(await decryptSecret(KEY, String(stored.access_token_enc))).toBe("mill-access");

    const reuse = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/mill/start?invite=${encodeURIComponent(invite)}`),
      appEnv,
    );
    expect(reuse.status).toBe(410);
  });

  it("does not let one mill see or overwrite another mill", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const millA = await createMill(appEnv, "Usina A");
    const millB = await createMill(appEnv, "Usina B");
    const { fetchMock } = deereMock();
    await connectMill(appEnv, millA.inviteUrl, fetchMock);
    const statusB = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${millB.mill.id}`, { headers: staffHeaders() }),
      appEnv,
    );
    const body = await statusB.json();
    expect(body.mill.connected).toBe(false);
    const exportB = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${millB.mill.id}/fields`, { headers: staffHeaders() }),
      appEnv,
      fetchMock,
    );
    expect(exportB.status).toBe(404);
    expect(db.millConnections.size).toBe(1);
    expect([...db.millConnections.values()][0].mill_id).toBe(millA.mill.id);
  });
});

describe("durable mill connections", () => {
  it("keeps the mill connection after the 7-day session cleanup", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const { fetchMock } = deereMock();
    await connectMill(appEnv, created.inviteUrl, fetchMock);
    for (const session of db.sessions.values()) session.expires_at = Date.now() - 1;
    await cleanupExpired(appEnv, fetchMock);
    expect(db.sessions.size).toBe(0);
    expect(db.connections.size).toBe(0);
    expect(db.millConnections.size).toBe(1);
    const exported = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields`, { headers: staffHeaders() }),
      appEnv,
      fetchMock,
    );
    expect(exported.status).toBe(200);
    const page = await exported.json();
    expect(page.features.length).toBe(1);
    expect(page.fieldsWithoutBoundary.length).toBe(1);
    expect(JSON.stringify(page)).not.toContain("mill-access");
  });

  it("refreshes mill tokens and marks reconnect when refresh is rejected", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const ok = deereMock();
    await connectMill(appEnv, created.inviteUrl, ok.fetchMock);
    const row = [...db.millConnections.values()][0];
    row.token_expires_at = Date.now() - 1000;
    const exported = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields`, { headers: staffHeaders() }),
      appEnv,
      ok.fetchMock,
    );
    expect(exported.status).toBe(200);
    expect(await decryptSecret(KEY, String(row.refresh_token_enc))).toBe("mill-refresh-2");

    row.token_expires_at = Date.now() - 1000;
    const rejected = deereMock({ refreshStatus: 401 });
    const failed = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields`, { headers: staffHeaders() }),
      appEnv,
      rejected.fetchMock,
    );
    expect(failed.status).toBe(401);
    expect(row.status).toBe("needs_reconnect");
  });

  it("lets the mill disconnect with a management link", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const { fetchMock } = deereMock();
    await connectMill(appEnv, created.inviteUrl, fetchMock);
    const manage = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/manage-link`, {
        method: "POST",
        headers: staffHeaders(),
      }),
      appEnv,
    );
    const body = (await manage.json()) as { manageUrl: string };
    const token = new URL(body.manageUrl).searchParams.get("token") || "";
    const page = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/mill/manage?token=${encodeURIComponent(token)}&lang=en`),
      appEnv,
    );
    expect(await page.text()).toContain("Disconnect now");
    const disconnect = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/mill/disconnect", {
        method: "POST",
        headers: {
          Origin: "https://ikshuintelligence.com",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: `manage=${encodeURIComponent(token)}&lang=en`,
      }),
      appEnv,
      fetchMock,
    );
    expect(disconnect.status).toBe(200);
    expect(db.millConnections.size).toBe(0);
  });

  it("lets staff revoke and deletes tokens", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const { fetchMock } = deereMock();
    await connectMill(appEnv, created.inviteUrl, fetchMock);
    const revoked = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/revoke`, {
        method: "POST",
        headers: staffHeaders(),
      }),
      appEnv,
      fetchMock,
    );
    expect(revoked.status).toBe(200);
    expect(db.millConnections.size).toBe(0);
  });
});

describe("boundary conversion and pagination", () => {
  it("converts multipolygons, rings, interior holes, and passable flags", () => {
    const converted = convertDeereBoundary({
      area: { valueAsDouble: 8.2, unit: "ha" },
      multipolygons: [
        {
          rings: [
            {
              type: "exterior",
              passable: false,
              points: [
                { lat: -21.32, lon: -48.06 },
                { lat: -21.32, lon: -48.05 },
                { lat: -21.33, lon: -48.05 },
                { lat: -21.32, lon: -48.06 },
              ],
            },
            {
              type: "interior",
              passable: true,
              points: [
                { lat: -21.322, lon: -48.058 },
                { lat: -21.322, lon: -48.057 },
                { lat: -21.323, lon: -48.057 },
                { lat: -21.322, lon: -48.058 },
              ],
            },
          ],
        },
      ],
    });
    expect(converted.geometry?.type).toBe("MultiPolygon");
    expect(converted.geometry?.coordinates[0].length).toBe(2);
    expect(converted.geometry?.coordinates[0][0][0]).toEqual([-48.06, -21.32]);
    expect(converted.rings[1]).toEqual({ type: "interior", passable: true, pointCount: 4 });
    expect(converted.areaHa).toBe(8.2);
  });

  it("paginates field export with a cursor", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const { fetchMock } = deereMock({ fieldPages: 45 });
    await connectMill(appEnv, created.inviteUrl, fetchMock);
    const first = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields`, { headers: staffHeaders() }),
      appEnv,
      fetchMock,
    );
    const page = await first.json();
    expect(page.nextCursor).toBeTruthy();
    const second = await handleRequest(
      new Request(
        `https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields?cursor=${encodeURIComponent(page.nextCursor)}`,
        { headers: staffHeaders() },
      ),
      appEnv,
      fetchMock,
    );
    const page2 = await second.json();
    expect(page2.fieldsWithoutBoundary.length + page.fieldsWithoutBoundary.length).toBeGreaterThan(1);
  });
});
