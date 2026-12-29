import { htmlResponse, jsonResponse, redirectResponse } from "./http";

export async function handleMockProvider(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "");

  if (path.endsWith("/authorize") && request.method === "GET") {
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    const state = url.searchParams.get("state") || "";
    let target: URL;
    try {
      target = new URL(redirectUri);
    } catch {
      return htmlResponse("Invalid mock redirect.", 400);
    }
    if (target.origin !== url.origin || target.pathname !== "/callback") {
      return htmlResponse("Invalid mock redirect.", 400);
    }
    target.searchParams.set("code", "mock-code");
    target.searchParams.set("state", state);
    const href = target.toString().replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    return htmlResponse(`<!DOCTYPE html><html><body>
      <h1>Mock provider consent</h1>
      <p>This local mock stands in for the real provider.</p>
      <p><a href="${href}">Approve read access</a></p>
    </body></html>`);
  }

  if ((path.endsWith("/token") || path.endsWith("/revoke")) && request.method === "POST") {
    if (path.endsWith("/revoke")) return jsonResponse({ revoked: true });
    return jsonResponse({
      access_token: "mock-access",
      refresh_token: "mock-refresh",
      expires_in: 3600,
      token_type: "Bearer",
    });
  }

  if (path.includes("/platform/organizations") && path.endsWith("/fields")) {
    return jsonResponse({
      total: 2,
      values: [
        { id: "f1", name: "North field" },
        { id: "f2", name: "South field" },
      ],
      links: [],
    });
  }

  if (path.endsWith("/platform/organizations")) {
    return jsonResponse({
      total: 1,
      values: [{ id: "11", name: "Mill Org", links: [{ rel: "manage_connections", uri: "https://connections.deere.com/x" }] }],
      links: [],
    });
  }

  if (path.endsWith("/v1/companies")) {
    return jsonResponse({ companies: [{ id: "ACC1", name: "Grower Co" }] });
  }

  if (path.includes("/v1/companies/") && path.endsWith("/overview")) {
    return jsonResponse({
      companyId: "ACC1",
      companyName: "Grower Co",
      growers: [{ id: "g1", name: "Grower", farms: [{ id: "farm1", name: "Farm", fields: [{ id: "fld1", name: "Plot 9" }] }] }],
    });
  }

  return jsonResponse({ error: "mock_not_found" }, 404);
}

export function mockAuthorizeRedirect(authorizeUrl: string): Response {
  return redirectResponse(authorizeUrl);
}
