import { escapeHtml } from "./http";
import type { InventoryResult, NamedItem, ProviderId } from "./types";

interface PageModel {
  deereReady: boolean;
  cnhReady: boolean;
  deereConnected: boolean;
  cnhConnected: boolean;
  notice?: string;
  error?: string;
  inventory?: InventoryResult | null;
  partnership?: boolean;
  returnLinks?: { label: string; href: string }[];
  focusProvider?: ProviderId | null;
}

function listBlock(title: string, count: number, partial: boolean, items: NamedItem[]): string {
  const rows = items
    .map((item) => `<li><span>${escapeHtml(item.name)}</span><code>${escapeHtml(item.id)}</code></li>`)
    .join("");
  const label = partial ? `${count}+` : String(count);
  return `<section class="panel"><h3>${escapeHtml(title)} <strong>${escapeHtml(label)}</strong>${
    partial ? ` <span class="muted">partial</span>` : ""
  }</h3>${rows ? `<ul class="list">${rows}</ul>` : `<p class="muted">None returned.</p>`}</section>`;
}

export function renderConnectPage(model: PageModel): string {
  const notice = model.notice ? `<p class="ok">${escapeHtml(model.notice)}</p>` : "";
  const error = model.error ? `<p class="warn">${escapeHtml(model.error)}</p>` : "";
  const inventory = model.inventory
    ? `${listBlock(
        model.inventory.provider === "deere" ? "Organizations" : "Companies",
        model.inventory.organizationCount,
        model.inventory.organizationCountPartial,
        model.inventory.organizations.slice(0, 8),
      )}${listBlock("Fields", model.inventory.fieldCount, model.inventory.fieldCountPartial, model.inventory.fields.slice(0, 8))}
      ${model.inventory.notes.map((note) => `<p class="muted">${escapeHtml(note)}</p>`).join("")}
      ${
        model.inventory.connectionsUrl
          ? `<p><a class="btn" href="${escapeHtml(model.inventory.connectionsUrl)}">Finish John Deere organization access</a></p>`
          : ""
      }`
    : "";
  const returns =
    model.returnLinks && model.returnLinks.length
      ? `<section class="panel"><h3>Return to FieldOps</h3><p class="muted">CNH does not say which brand portal started this visit. Choose the portal you came from.</p><div class="actions">${model.returnLinks
          .map((link) => `<a class="btn secondary" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`)
          .join("")}</div></section>`
      : "";

  const providerCard = (
    id: ProviderId,
    title: string,
    ready: boolean,
    connected: boolean,
    blurb: string,
  ) => {
    const start = `/connect/start?provider=${id}${id === "cnh" && model.partnership ? "&from=partnership" : ""}`;
    return `
    <article class="card${model.focusProvider === id ? " focus" : ""}">
      <h2>${escapeHtml(title)}</h2>
      <p>${escapeHtml(blurb)}</p>
      <p class="status">${connected ? "Connected in this browser" : ready ? "Not connected" : "This provider is not available yet"}</p>
      <div class="actions">
        ${ready ? `<a class="btn" href="${start}">${connected ? "Reconnect" : "Connect"}</a>` : ""}
        ${
          connected
            ? `<a class="btn secondary" href="/connect/check?provider=${id}">Read fields</a>
               <form method="post" action="/connect/disconnect">
                 <input type="hidden" name="provider" value="${id}">
                 <button class="btn danger" type="submit">Disconnect</button>
               </form>`
            : ""
        }
      </div>
    </article>`;
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CaneOS field connections</title>
  <style>
    :root { color-scheme: light; --ink:#1c2416; --muted:#5c6754; --line:#d7dece; --bg:#f4f1e8; --card:#fffdf8; --green:#2f6b3a; --green-ink:#fff; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: "Segoe UI", sans-serif; background:var(--bg); color:var(--ink); }
    main { max-width: 920px; margin: 0 auto; padding: 32px 20px 64px; }
    header { margin-bottom: 28px; }
    .brand { letter-spacing: .14em; font-size: 12px; color: var(--green); font-weight: 700; }
    h1 { margin: 8px 0; font-size: 32px; }
    p { line-height: 1.5; }
    .muted, .status { color: var(--muted); }
    .grid { display:grid; gap:16px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
    .card, .panel { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 20px; }
    .card.focus { outline: 2px solid var(--green); }
    .actions { display:flex; flex-wrap:wrap; gap:8px; margin-top: 16px; }
    .btn { appearance:none; border:0; background:var(--green); color:var(--green-ink); text-decoration:none; padding:10px 14px; border-radius: 999px; font-weight:600; cursor:pointer; }
    .btn.secondary { background:#e7efe4; color:var(--ink); }
    .btn.danger { background:#8a3b2a; }
    .ok { color: var(--green); }
    .warn { color: #8a3b2a; }
    .list { list-style:none; padding:0; margin:12px 0 0; }
    .list li { display:flex; justify-content:space-between; gap:12px; padding:8px 0; border-top:1px solid var(--line); }
    code { color: var(--muted); font-size: 12px; }
    footer { margin-top: 28px; color: var(--muted); font-size: 14px; }
  </style>
</head>
<body>
  <main>
    <header>
      <div class="brand">CANEOS</div>
      <h1>Connect a farm account</h1>
      <p>A sugar mill can connect a John Deere Operations Center or CNH FieldOps account so CaneOS can read organization or company names and field names. Access is read-only.</p>
      ${notice}${error}
    </header>
    <div class="grid">
      ${providerCard("deere", "John Deere Operations Center", model.deereReady, model.deereConnected, "Sign in with John Deere and choose which organizations CaneOS may read.")}
      ${providerCard("cnh", "CNH FieldOps", model.cnhReady, model.cnhConnected, "Sign in with a FieldOps grower account. CaneOS reads companies and fields only.")}
    </div>
    ${inventory}
    ${returns}
    <footer>
      CaneOS stores connection tokens on the server for this browser session. Disconnect deletes those stored tokens. This page only reads organization, company, and field names.
    </footer>
  </main>
</body>
</html>`;
}

export function renderMessagePage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: "Segoe UI", sans-serif; background:#f4f1e8; color:#1c2416; margin:0; }
    main { max-width: 640px; margin: 48px auto; padding: 0 20px; }
    a { color:#2f6b3a; }
  </style>
</head>
<body>
  <main>
    <p>CANEOS</p>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <p><a href="/connect">Back to connections</a></p>
  </main>
</body>
</html>`;
}
