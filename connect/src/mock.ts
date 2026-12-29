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

  if (path.includes("/platform/organizations") && path.endsWith("/boundaries") && !path.includes("/fields/")) {
    return jsonResponse({
      total: 1,
      values: [
        {
          id: "b1",
          name: "North field",
          active: true,
          area: { valueAsDouble: 12.5, unit: "ha" },
          multipolygons: [
            {
              rings: [
                {
                  type: "exterior",
                  passable: false,
                  points: [
                    { lat: -21.321, lon: -48.065 },
                    { lat: -21.321, lon: -48.064 },
                    { lat: -21.322, lon: -48.064 },
                    { lat: -21.322, lon: -48.065 },
                    { lat: -21.321, lon: -48.065 },
                  ],
                },
                {
                  type: "interior",
                  passable: true,
                  points: [
                    { lat: -21.3213, lon: -48.0647 },
                    { lat: -21.3213, lon: -48.0645 },
                    { lat: -21.3215, lon: -48.0645 },
                    { lat: -21.3215, lon: -48.0647 },
                    { lat: -21.3213, lon: -48.0647 },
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

  if (path.includes("/platform/organizations") && path.includes("/fields/") && path.endsWith("/boundaries")) {
    if ([...url.searchParams.keys()].length) return jsonResponse({ code: "bad_query", message: "unexpected boundary query" }, 400);
    if (path.includes("/fields/f1/")) {
      return jsonResponse({
        total: 1,
        values: [
          {
            id: "b1",
            active: true,
            area: { valueAsDouble: 12.5, unit: "ha" },
            multipolygons: [
              {
                rings: [
                  {
                    type: "exterior",
                    passable: false,
                    points: [
                      { lat: -21.321, lon: -48.065 },
                      { lat: -21.321, lon: -48.064 },
                      { lat: -21.322, lon: -48.064 },
                      { lat: -21.322, lon: -48.065 },
                      { lat: -21.321, lon: -48.065 },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        links: [],
      });
    }
    return jsonResponse({ total: 0, values: [], links: [] });
  }

  if (path.includes("/platform/organizations") && path.endsWith("/fields")) {
    if (request.headers.get("Accept-UOM-System")) return jsonResponse({ code: "bad_uom" }, 400);
    for (const key of url.searchParams.keys()) {
      if (!["itemLimit", "pageOffset", "embed"].includes(key)) return jsonResponse({ code: "bad_query", message: key }, 400);
    }
    const embed = url.searchParams.get("embed") || "";
    if (embed && embed !== "activeBoundary") return jsonResponse({ code: "bad_embed" }, 400);
    const northBoundary = embed === "activeBoundary"
      ? {
          id: "b1",
          active: true,
          area: { valueAsDouble: 12.5, unit: "ha" },
          multipolygons: [
            {
              rings: [
                {
                  type: "exterior",
                  passable: false,
                  points: [
                    { lat: -21.321, lon: -48.065 },
                    { lat: -21.321, lon: -48.064 },
                    { lat: -21.322, lon: -48.064 },
                    { lat: -21.322, lon: -48.065 },
                    { lat: -21.321, lon: -48.065 },
                  ],
                },
              ],
            },
          ],
        }
      : undefined;
    return jsonResponse({
      total: 2,
      values: [
        { id: "f1", name: "North field", farms: { farms: [{ id: "farm1", name: "Fazenda Norte" }] }, activeBoundary: northBoundary },
        {
          id: "f2",
          name: "Talhão São João",
          farms: { farms: [{ id: "farm2", name: "Fazenda Sul" }] },
          links: [{ rel: "boundaries", uri: "https://partnerapi.deere.com/platform/organizations/11/fields/f2/boundaries" }],
        },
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
