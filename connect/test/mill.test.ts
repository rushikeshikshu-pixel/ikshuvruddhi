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

function deereMock(options: { orgs?: Record<string, unknown>[]; refreshStatus?: number; fieldPages?: number; rejectUnknown?: boolean; rejectEmbed?: boolean; boundaryStatus?: number } = {}) {
  const orgs = options.orgs || [
    { id: "11", name: "Mill Org", links: [{ rel: "manage_connections", uri: "https://connections.deere.com/x" }] },
  ];
  let refreshCount = 0;
  const fetchMock = mockFetch(async (url, init) => {
    const headers = new Headers(init?.headers);
    if (options.rejectUnknown !== false && headers.get("Accept-UOM-System")) {
      return new Response(JSON.stringify({ code: "bad_uom", message: "Accept-UOM-System rejected" }), { status: 400 });
    }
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
    if (url.includes("/fields/") && url.includes("/boundaries")) {
      const parsed = new URL(url);
      if (options.rejectUnknown !== false && [...parsed.searchParams.keys()].length) {
        return new Response(JSON.stringify({ code: "bad_query", message: "unexpected boundary query" }), { status: 400 });
      }
      if (options.boundaryStatus) {
        return new Response(JSON.stringify({ code: "boundary_down", message: "boundary read failed" }), { status: options.boundaryStatus });
      }
      return Response.json({ total: 0, values: [], links: [] });
    }
    if (url.includes("/fields")) {
      const pages = options.fieldPages || 1;
      const parsed = new URL(url);
      if (options.rejectUnknown !== false) {
        for (const key of parsed.searchParams.keys()) {
          if (!["itemLimit", "pageOffset", "embed"].includes(key)) {
            return new Response(JSON.stringify({ code: "bad_query", message: `unexpected ${key}` }), { status: 400 });
          }
        }
        const embed = parsed.searchParams.get("embed");
        if (embed && (options.rejectEmbed || embed !== "activeBoundary")) {
          return new Response(JSON.stringify({ code: "bad_embed", message: "embed rejected" }), { status: 400 });
        }
      }
      const pageSize = Number(parsed.searchParams.get("itemLimit") || "10");
      const pageOffset = Number(parsed.searchParams.get("pageOffset") || "0");
      const page = Math.floor(pageOffset / pageSize);
      const unicode = "Talhão São João";
      if (pages === 1) {
        return Response.json({
          total: 2,
          values: [
            {
              id: "f1",
              name: unicode,
              farms: { farms: [{ name: "Fazenda" }] },
              activeBoundary: {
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
              },
            },
            {
              id: "f2",
              name: "Field 2",
              farms: { farms: [{ name: "Fazenda" }] },
              links: [{ rel: "boundaries", uri: "https://partnerapi.deere.com/platform/organizations/11/fields/f2/boundaries" }],
            },
          ],
          links: [],
        });
      }
      const start = pageOffset;
      const values = [];
      for (let i = 0; i < pageSize && start + i < pages; i += 1) {
        const n = start + i + 1;
        values.push({
          id: `f${n}`,
          name: n === 1 ? unicode : `Field ${n}`,
          farms: { farms: [{ name: "Fazenda" }] },
          links: [{ rel: "boundaries", uri: `https://partnerapi.deere.com/platform/organizations/11/fields/f${n}/boundaries` }],
          activeBoundary:
            n === 1
              ? {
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
                }
              : undefined,
        });
      }
      const nextOffset = pageOffset + pageSize;
      const links =
        nextOffset < pages
          ? [{ rel: "nextPage", uri: `https://partnerapi.deere.com/platform/organizations/11/fields?itemLimit=${pageSize}&pageOffset=${nextOffset}` }]
          : [];
      return Response.json({ total: pages, values, links });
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
  if (callback.status === 200) {
    await handleRequest(
      new Request("https://ikshuintelligence.com/connect/mill/orgs", {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: "https://ikshuintelligence.com",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "org=11&lang=pt",
      }),
      appEnv,
      fetchMock,
    );
  }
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

  it("does not burn an invite when a preview bot opens the URL or consent is denied", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const invite = new URL(created.inviteUrl).searchParams.get("invite") || "";
    const preview = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/mill?invite=${encodeURIComponent(invite)}`, {
        headers: { "User-Agent": "Slackbot-LinkExpanding 1.0" },
      }),
      appEnv,
    );
    expect(preview.status).toBe(200);
    expect([...db.invites.values()][0].used_at).toBeNull();
    const started = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/mill/start?invite=${encodeURIComponent(invite)}&lang=pt`),
      appEnv,
    );
    const cookie = cookieFrom(started);
    const state = new URL(started.headers.get("Location") || "").searchParams.get("state") || "";
    const denied = await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?error=access_denied&state=${state}`, { headers: { Cookie: cookie } }),
      appEnv,
    );
    expect(denied.status).toBe(303);
    expect([...db.invites.values()][0].used_at).toBeNull();
    const retry = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/mill/start?invite=${encodeURIComponent(invite)}`, {
        headers: { Cookie: cookie },
      }),
      appEnv,
    );
    expect(retry.status).toBe(303);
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

  it("does not bind the same Deere organization to two mills", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const millA = await createMill(appEnv, "Usina A");
    const millB = await createMill(appEnv, "Usina B");
    const { fetchMock } = deereMock();
    await connectMill(appEnv, millA.inviteUrl, fetchMock);
    const second = await connectMill(appEnv, millB.inviteUrl, fetchMock);
    expect(db.millOrgs.size).toBe(1);
    expect([...db.millOrgs.values()][0].mill_id).toBe(millA.mill.id);
    expect(second.callback.status).toBe(200);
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

    row.status = "connected";
    row.token_expires_at = Date.now() - 1000;
    const transient = deereMock({ refreshStatus: 503 });
    const unavailable = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields`, { headers: staffHeaders() }),
      appEnv,
      transient.fetchMock,
    );
    expect(unavailable.status).toBe(502);
    expect(row.status).toBe("connected");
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
    for (const session of db.sessions.values()) session.expires_at = Date.now() - 1;
    await cleanupExpired(appEnv, fetchMock);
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
    expect(convertDeereBoundary({ area: { valueAsDouble: 8.2, unit: "furlong" }, multipolygons: [] }).areaHa).toBeNull();
    expect(convertDeereBoundary({ area: { valueAsDouble: 10, unit: "acre" }, multipolygons: [] }).areaHa).toBeCloseTo(4.0468564224);
  });

  it("falls back when Deere rejects optional field params and remembers the variant", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const { fetchMock } = deereMock({ fieldPages: 250, rejectUnknown: true });
    await connectMill(appEnv, created.inviteUrl, fetchMock);
    const first = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields`, { headers: staffHeaders() }),
      appEnv,
      fetchMock,
    );
    expect(first.status).toBe(200);
    const page = (await first.json()) as { nextCursor: string | null; fieldsVariant: string; fieldsWithoutBoundary: { reason: string }[] };
    expect(page.fieldsVariant).toBe("embed_active");
    expect(page.fieldsWithoutBoundary.every((row) => row.reason !== "boundary_read_failed")).toBe(true);

    const fallbackEnv = env();
    const fallbackMill = await createMill(fallbackEnv, "Usina Fallback");
    const fallback = deereMock({ rejectUnknown: true, rejectEmbed: true });
    await connectMill(fallbackEnv, fallbackMill.inviteUrl, fallback.fetchMock);
    const second = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${fallbackMill.mill.id}/fields`, { headers: staffHeaders() }),
      fallbackEnv,
      fallback.fetchMock,
    );
    expect(second.status).toBe(200);
    const fallbackPage = (await second.json()) as { fieldsVariant: string; features: unknown[]; fieldsWithoutBoundary: { reason: string }[] };
    expect(fallbackPage.fieldsVariant).toBe("paged");
    expect(fallbackPage.features.length + fallbackPage.fieldsWithoutBoundary.length).toBe(2);
  });

  it("reports a failed boundary read separately from a missing boundary", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const { fetchMock } = deereMock({ rejectUnknown: true, boundaryStatus: 500 });
    await connectMill(appEnv, created.inviteUrl, fetchMock);
    const exported = await handleRequest(
      new Request(`https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields`, { headers: staffHeaders() }),
      appEnv,
      fetchMock,
    );
    expect(exported.status).toBe(200);
    const page = (await exported.json()) as { fieldsWithoutBoundary: { fieldId: string; reason: string }[] };
    expect(page.fieldsWithoutBoundary.some((row) => row.fieldId === "f2" && row.reason === "boundary_read_failed")).toBe(true);
    expect(page.fieldsWithoutBoundary.some((row) => row.reason === "no_active_boundary")).toBe(false);
  });

  it("paginates a few thousand fields with a small cursor and Unicode names", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const created = await createMill(appEnv);
    const { fetchMock } = deereMock({ fieldPages: 2500 });
    await connectMill(appEnv, created.inviteUrl, fetchMock);
    let cursor: string | null = null;
    let features = 0;
    let missing = 0;
    let pages = 0;
    let sawUnicode = false;
    do {
      const url = cursor
        ? `https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields?cursor=${encodeURIComponent(cursor)}`
        : `https://ikshuintelligence.com/connect/staff/mills/${created.mill.id}/fields`;
      const response = await handleRequest(new Request(url, { headers: staffHeaders() }), appEnv, fetchMock);
      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        features: { properties: { name: string } }[];
        fieldsWithoutBoundary: unknown[];
        nextCursor: string | null;
      };
      features += page.features.length;
      missing += page.fieldsWithoutBoundary.length;
      if (page.features.some((feature) => feature.properties.name.includes("Talhão"))) sawUnicode = true;
      if (page.nextCursor) {
        expect(page.nextCursor.length).toBeLessThan(200);
        expect(page.nextCursor).not.toMatch(/Talh/);
      }
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 80);
    expect(features + missing).toBe(2500);
    expect(sawUnicode).toBe(true);
    expect(pages).toBeGreaterThan(1);
  });
});
