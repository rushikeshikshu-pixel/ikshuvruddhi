import { describe, expect, it } from "vitest";
import { cleanupExpired, handleRequest } from "../src/index";
import { decryptSecret } from "../src/crypto";
import { assertReadOnlyApiCall } from "../src/providers";
import type { AppEnv } from "../src/types";
import { MemoryD1 } from "./d1";

const KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");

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
    ...overrides,
  };
}

function cookieFrom(response: Response): string {
  const raw = response.headers.get("Set-Cookie") || "";
  return raw.split(";")[0];
}

async function start(appEnv: AppEnv, provider: string, extra = "") {
  const started = await handleRequest(
    new Request(`https://ikshuintelligence.com/connect/start?provider=${provider}${extra}`),
    appEnv,
    fetch,
  );
  const cookie = cookieFrom(started);
  return { cookie, started, location: started.headers.get("Location") || "" };
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  };
}

describe("connect page", () => {
  it("renders honest CaneOS copy", async () => {
    const response = await handleRequest(new Request("https://ikshuintelligence.com/connect"), env());
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("CANEOS");
    expect(html).toContain("read-only");
    expect(html).toContain("only reads organization, company, and field names");
    expect(html).not.toMatch(/sync/i);
    expect(html).not.toContain("TOKEN_ENCRYPTION_KEY");
    expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
  });

  it("gates providers independently and hides secret names", async () => {
    const appEnv = env(new MemoryD1(), { CNH_CLIENT_SECRET: "", CNH_SUBSCRIPTION_KEY: "" });
    const page = await handleRequest(new Request("https://ikshuintelligence.com/connect"), appEnv);
    const html = await page.text();
    expect(html).toContain("/connect/start?provider=deere");
    expect(html).toContain("This provider is not available yet");
    expect(html).not.toContain("CNH_CLIENT_SECRET");
    const deere = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/start?provider=deere"),
      appEnv,
    );
    expect(deere.headers.get("Location")).toContain("signin.johndeere.com");
    const cnh = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/start?provider=cnh"),
      appEnv,
    );
    expect(cnh.headers.get("Location")).toBe("/connect?error=config");
  });

  it("does not auto-start OAuth or write a session on an anonymous connect visit", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const page = await handleRequest(new Request("https://ikshuintelligence.com/connect?provider=deere"), appEnv);
    expect(page.status).toBe(200);
    expect(page.headers.get("Set-Cookie")).toBeNull();
    expect(db.sessions.size).toBe(0);
    const html = await page.text();
    expect(html).toContain("/connect/start?provider=deere");
    const denied = await handleRequest(new Request("https://ikshuintelligence.com/connect?provider=deere&error=denied"), appEnv);
    expect(denied.status).toBe(200);
    expect(await denied.text()).toContain("Sign-in was cancelled.");
    const disabled = await handleRequest(
      new Request("https://ikshuintelligence.com/connect?provider=cnh"),
      env(new MemoryD1(), { CNH_CLIENT_SECRET: "" }),
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.text()).toContain("This provider is not available yet");
  });

  it("keeps mock providers off a production host even if MOCK_PROVIDERS is set", async () => {
    const appEnv = env(new MemoryD1(), { MOCK_PROVIDERS: "1" });
    const started = await handleRequest(new Request("https://ikshuintelligence.com/connect/start?provider=deere"), appEnv);
    expect(started.headers.get("Location")).toContain("https://signin.johndeere.com/");
    const mock = await handleRequest(new Request("https://ikshuintelligence.com/connect/mock/deere/authorize"), appEnv);
    expect(mock.status).toBe(404);
  });

  it("passes unrelated prefixed paths through", async () => {
    const passed = await handleRequest(
      new Request("https://ikshuintelligence.com/connection"),
      env(),
      fetch,
      async () => new Response("pages-origin", { status: 200 }),
    );
    expect(await passed.text()).toBe("pages-origin");
  });
});

describe("OAuth state", () => {
  it("rejects a callback with no state and does not exchange the code", async () => {
    const appEnv = env();
    const started = await handleRequest(new Request("https://ikshuintelligence.com/connect/start?provider=cnh"), appEnv);
    const cookie = cookieFrom(started);
    let tokenCalls = 0;
    const response = await handleRequest(
      new Request("https://ikshuintelligence.com/callback?code=abc", { headers: { Cookie: cookie } }),
      appEnv,
      mockFetch(async () => {
        tokenCalls += 1;
        return Response.json({ access_token: "should-not-run" });
      }),
    );
    expect(response.headers.get("Location")).toBe("/connect?error=state");
    expect(tokenCalls).toBe(0);
  });

  it("rejects reused or foreign state", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const { cookie, location } = await start(appEnv, "deere");
    const state = new URL(location).searchParams.get("state") || "";
    const fetchMock = mockFetch(async (url) => {
      if (url.includes("/token")) {
        return Response.json({ access_token: "access-a", refresh_token: "refresh-a", expires_in: 3600 });
      }
      if (url.includes("/organizations")) {
        return Response.json({ values: [], links: [] });
      }
      return new Response("no", { status: 404 });
    });
    const first = await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=one&state=${state}`, { headers: { Cookie: cookie } }),
      appEnv,
      fetchMock,
    );
    expect(first.headers.get("Location")).toBe("/connect?notice=connected");
    const reuse = await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=one&state=${state}`, { headers: { Cookie: cookie } }),
      appEnv,
      fetchMock,
    );
    expect(reuse.headers.get("Location")).toBe("/connect?error=state");

    const other = await handleRequest(new Request("https://ikshuintelligence.com/connect"), appEnv);
    const otherCookie = cookieFrom(other);
    const foreign = await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=one&state=${state}`, { headers: { Cookie: otherCookie } }),
      appEnv,
      fetchMock,
    );
    expect(foreign.headers.get("Location")).toBe("/connect?error=state");
  });

  it("handles denied consent", async () => {
    const appEnv = env();
    const { cookie, location } = await start(appEnv, "cnh");
    const state = new URL(location).searchParams.get("state") || "";
    const response = await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?error=access_denied&state=${state}`, {
        headers: { Cookie: cookie },
      }),
      appEnv,
    );
    expect(response.headers.get("Location")).toBe("/connect?error=denied");
  });
});

describe("provider flows", () => {
  it("completes Deere OAuth, org connection, and read-only inventory", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const { cookie, location } = await start(appEnv, "deere");
    expect(location).toContain("code_challenge=");
    expect(location).toContain("https://signin.johndeere.com/");
    const state = new URL(location).searchParams.get("state") || "";
    let orgCalls = 0;
    const fetchMock = mockFetch(async (url, init) => {
      if (url.includes("/token")) {
        const body = String(init?.body || "");
        expect(body).toContain("code_verifier=");
        expect(body).not.toContain("access-a");
        return Response.json({ access_token: "deere-access", refresh_token: "deere-refresh", expires_in: 3600 });
      }
      if (url.includes("/organizations?") || url.endsWith("/organizations")) {
        orgCalls += 1;
        if (orgCalls === 1) {
          return Response.json({
            total: 1,
            values: [
              {
                id: "11",
                name: "Mill Org",
                links: [{ rel: "connections", uri: "https://connections.deere.com/connections/abc/select-organizations" }],
              },
            ],
            links: [],
          });
        }
        return Response.json({
          total: 1,
          values: [{ id: "11", name: "Mill Org", links: [{ rel: "manage_connections", uri: "https://connections.deere.com/x" }] }],
          links: [],
        });
      }
      if (url.includes("/fields")) {
        return Response.json({
          total: 2,
          values: [
            { id: "f1", name: "North field" },
            { id: "f2", name: "South field" },
          ],
          links: [],
        });
      }
      return new Response("missing", { status: 404 });
    });

    const callback = await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=deere-code&state=${state}`, { headers: { Cookie: cookie } }),
      appEnv,
      fetchMock,
    );
    expect(callback.headers.get("Location")).toContain("https://connections.deere.com/connections/abc/select-organizations");
    expect(callback.headers.get("Location")).toContain("redirect_uri=");
    expect(callback.headers.get("Location")).not.toContain("deere-code");

    const returned = await handleRequest(
      new Request("https://ikshuintelligence.com/callback", { headers: { Cookie: cookie } }),
      appEnv,
      fetchMock,
    );
    expect(returned.headers.get("Location")).toBe("/connect?notice=connected");

    const stored = [...db.connections.values()][0];
    expect(String(stored.access_token_enc)).not.toContain("deere-access");
    expect(await decryptSecret(KEY, String(stored.access_token_enc))).toBe("deere-access");

    const inventory = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/inventory?provider=deere", { headers: { Cookie: cookie } }),
      appEnv,
      fetchMock,
    );
    const body = await inventory.json();
    expect(body.organizationCount).toBe(1);
    expect(body.fieldCount).toBe(2);
    expect(JSON.stringify(body)).not.toContain("deere-access");
  });

  it("completes CNH OAuth and stays on connect when the brand is unknown", async () => {
    const appEnv = env();
    const started = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/start?provider=cnh&from=partnership"),
      appEnv,
    );
    const cookie = cookieFrom(started);
    const location = started.headers.get("Location") || "";
    expect(location).toContain("https://identity.cnhind.com/authorize");
    expect(location).toContain("audience=");
    expect(location).toContain("connection=PROD-ADFS-CONN");
    expect(location).not.toContain("code_challenge=");
    const state = new URL(location).searchParams.get("state") || "";
    const fetchMock = mockFetch(async (url) => {
      if (url.includes("/oauth/token")) {
        return Response.json({ access_token: "cnh-access", refresh_token: "cnh-refresh", expires_in: 1800 });
      }
      if (url.includes("/companies") && !url.includes("/overview")) {
        expect(url).not.toContain("pageNumber");
        return Response.json({ companies: [{ id: "ACC1", name: "Grower Co" }] });
      }
      if (url.includes("/overview")) {
        return Response.json({
          companyId: "ACC1",
          growers: [{ id: "g1", farms: [{ id: "farm1", fields: [{ id: "fld1", name: "Plot 9" }] }] }],
        });
      }
      return new Response("missing", { status: 404 });
    });
    const callback = await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=cnh-code&state=${state}`, { headers: { Cookie: cookie } }),
      appEnv,
      fetchMock,
    );
    expect(callback.headers.get("Location")).toBe("/connect?notice=connected&from=partnership");

    const inventory = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/inventory?provider=cnh", { headers: { Cookie: cookie } }),
      appEnv,
      fetchMock,
    );
    const body = await inventory.json();
    expect(body.organizationCount).toBe(1);
    expect(body.fieldCount).toBe(1);
  });
});

describe("isolation, refresh, disconnect, writes", () => {
  it("does not leak another browser session connection", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const a = await start(appEnv, "deere");
    const state = new URL(a.location).searchParams.get("state") || "";
    const fetchMock = mockFetch(async (url) => {
      if (url.includes("/token")) return Response.json({ access_token: "secret-a", refresh_token: "r-a", expires_in: 3600 });
      if (url.includes("/organizations")) return Response.json({ total: 1, values: [{ id: "1", name: "A", links: [] }], links: [] });
      if (url.includes("/fields")) return Response.json({ total: 0, values: [], links: [] });
      return new Response("no", { status: 404 });
    });
    await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=a&state=${state}`, { headers: { Cookie: a.cookie } }),
      appEnv,
      fetchMock,
    );
    const bPage = await handleRequest(new Request("https://ikshuintelligence.com/connect"), appEnv);
    const bCookie = cookieFrom(bPage);
    const stolen = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/inventory?provider=deere", { headers: { Cookie: bCookie } }),
      appEnv,
      fetchMock,
    );
    expect(stolen.status).toBe(404);
    const html = await bPage.text();
    expect(html).toContain("Not connected");
  });

  it("refreshes and stores a rotated refresh token", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const started = await start(appEnv, "cnh");
    const state = new URL(started.location).searchParams.get("state") || "";
    let refreshCount = 0;
    const fetchMock = mockFetch(async (url, init) => {
      if (url.includes("/oauth/token")) {
        const body = String(init?.body || "");
        if (body.includes("grant_type=refresh_token")) {
          refreshCount += 1;
          expect(body).toContain("refresh_token=old-refresh");
          return Response.json({ access_token: "new-access", refresh_token: "rotated-refresh", expires_in: 1800 });
        }
        return Response.json({ access_token: "old-access", refresh_token: "old-refresh", expires_in: 1 });
      }
      if (url.includes("/companies") && !url.includes("overview")) {
        return Response.json({ companies: [] });
      }
      return new Response("no", { status: 404 });
    });
    await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=c&state=${state}`, { headers: { Cookie: started.cookie } }),
      appEnv,
      fetchMock,
    );
    const row = [...db.connections.values()][0];
    row.token_expires_at = Date.now() - 1000;
    const [one, two] = await Promise.all([
      handleRequest(
        new Request("https://ikshuintelligence.com/connect/inventory?provider=cnh", { headers: { Cookie: started.cookie } }),
        appEnv,
        fetchMock,
      ),
      handleRequest(
        new Request("https://ikshuintelligence.com/connect/inventory?provider=cnh", { headers: { Cookie: started.cookie } }),
        appEnv,
        fetchMock,
      ),
    ]);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    expect(refreshCount).toBe(1);
    expect(await decryptSecret(KEY, String(row.refresh_token_enc))).toBe("rotated-refresh");
  });

  it("deletes stored tokens on disconnect", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const started = await start(appEnv, "deere");
    const state = new URL(started.location).searchParams.get("state") || "";
    const fetchMock = mockFetch(async (url) => {
      if (url.includes("/token") || url.includes("/revoke")) {
        return Response.json({ access_token: "x", refresh_token: "y", expires_in: 3600 });
      }
      if (url.includes("/organizations")) return Response.json({ total: 0, values: [], links: [] });
      return new Response("{}", { status: 200 });
    });
    await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=z&state=${state}`, { headers: { Cookie: started.cookie } }),
      appEnv,
      fetchMock,
    );
    expect(db.connections.size).toBe(1);
    const disconnect = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/disconnect", {
        method: "POST",
        headers: {
          Cookie: started.cookie,
          Origin: "https://ikshuintelligence.com",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "provider=deere",
      }),
      appEnv,
      fetchMock,
    );
    expect(disconnect.headers.get("Location")).toBe("/connect?notice=disconnected");
    expect(db.connections.size).toBe(0);
  });

  it("blocks provider writes", async () => {
    expect(() => assertReadOnlyApiCall("POST", "https://partnerapi.deere.com/platform/organizations/1/fields")).toThrow(
      /write_blocked/,
    );
    expect(() => assertReadOnlyApiCall("PUT", "https://api-data.cnh.com/v1/companies/1/files")).toThrow(/write_blocked/);
    expect(() => assertReadOnlyApiCall("GET", "https://partnerapi.deere.com/platform/organizations")).not.toThrow();
    expect(() =>
      assertReadOnlyApiCall("POST", "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/token"),
    ).not.toThrow();
  });

  it("accepts disconnect when Origin is null but Sec-Fetch-Site is same-origin", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const started = await start(appEnv, "deere");
    const state = new URL(started.location).searchParams.get("state") || "";
    const fetchMock = mockFetch(async (url) => {
      if (url.includes("/token") || url.includes("/revoke")) {
        return Response.json({ access_token: "x", refresh_token: "y", expires_in: 3600, total: 0, values: [], links: [] });
      }
      if (url.includes("/organizations")) return Response.json({ total: 0, values: [], links: [] });
      return new Response("{}", { status: 200 });
    });
    await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=z&state=${state}`, { headers: { Cookie: started.cookie } }),
      appEnv,
      fetchMock,
    );
    const disconnect = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/disconnect", {
        method: "POST",
        headers: {
          Cookie: started.cookie,
          Origin: "null",
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "provider=deere",
      }),
      appEnv,
      fetchMock,
    );
    expect(disconnect.status).toBe(303);
    expect(db.connections.size).toBe(0);
  });

  it("forces a refresh after a 401 on a token that is not near expiry", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const started = await start(appEnv, "cnh");
    const state = new URL(started.location).searchParams.get("state") || "";
    let refreshCount = 0;
    let companyCalls = 0;
    const fetchMock = mockFetch(async (url, init) => {
      if (url.includes("/oauth/token")) {
        const body = String(init?.body || "");
        if (body.includes("grant_type=refresh_token")) {
          refreshCount += 1;
          return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 1800 });
        }
        return Response.json({ access_token: "old-access", refresh_token: "old-refresh", expires_in: 3600 });
      }
      if (url.includes("/companies") && !url.includes("overview")) {
        companyCalls += 1;
        if (companyCalls === 1) return new Response("no", { status: 401 });
        expect(String((init?.headers as Record<string, string>)?.Authorization || "")).toContain("fresh-access");
        return Response.json({ companies: [] });
      }
      return new Response("no", { status: 404 });
    });
    await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=c&state=${state}`, { headers: { Cookie: started.cookie } }),
      appEnv,
      fetchMock,
    );
    const inventory = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/inventory?provider=cnh", { headers: { Cookie: started.cookie } }),
      appEnv,
      fetchMock,
    );
    expect(inventory.status).toBe(200);
    expect(refreshCount).toBe(1);
  });

  it("treats an unrecognized CNH shape as an error", async () => {
    const appEnv = env();
    const started = await start(appEnv, "cnh");
    const state = new URL(started.location).searchParams.get("state") || "";
    const fetchMock = mockFetch(async (url) => {
      if (url.includes("/oauth/token")) {
        return Response.json({ access_token: "cnh-access", refresh_token: "cnh-refresh", expires_in: 1800 });
      }
      return Response.json({ unexpected: true });
    });
    await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=c&state=${state}`, { headers: { Cookie: started.cookie } }),
      appEnv,
      fetchMock,
    );
    const inventory = await handleRequest(
      new Request("https://ikshuintelligence.com/connect/inventory?provider=cnh", { headers: { Cookie: started.cookie } }),
      appEnv,
      fetchMock,
    );
    expect(inventory.status).toBe(502);
  });

  it("deletes expired sessions and their connections", async () => {
    const db = new MemoryD1();
    const appEnv = env(db);
    const started = await start(appEnv, "deere");
    const state = new URL(started.location).searchParams.get("state") || "";
    const fetchMock = mockFetch(async (url) => {
      if (url.includes("/token") || url.includes("/revoke")) {
        return Response.json({ access_token: "x", refresh_token: "y", expires_in: 3600 });
      }
      if (url.includes("/organizations")) return Response.json({ total: 0, values: [], links: [] });
      return new Response("{}", { status: 200 });
    });
    await handleRequest(
      new Request(`https://ikshuintelligence.com/callback?code=z&state=${state}`, { headers: { Cookie: started.cookie } }),
      appEnv,
      fetchMock,
    );
    for (const session of db.sessions.values()) session.expires_at = Date.now() - 1;
    await cleanupExpired(appEnv, fetchMock);
    expect(db.sessions.size).toBe(0);
    expect(db.connections.size).toBe(0);
  });
});
