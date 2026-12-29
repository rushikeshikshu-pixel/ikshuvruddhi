import { escapeHtml } from "./http";

export type MillLang = "pt" | "en";

export function parseLang(value: string | null): MillLang {
  return value === "en" ? "en" : "pt";
}

export function parseLangParam(params: URLSearchParams): MillLang {
  const values = params.getAll("lang");
  return parseLang(values.length ? values[values.length - 1] : null);
}

const COPY = {
  pt: {
    title: "Conectar a usina ao CaneOS",
    durable:
      "O CaneOS mantém acesso de leitura ao Operations Center desta usina até a conexão ser desconectada. A sessão do navegador não encerra esse acesso.",
    readonly: "O acesso é somente leitura: organizações, fazendas, talhões e limites. Não há escrita e não há dados de colheita ou operação.",
    connect: "Conectar John Deere",
    disconnect: "Desconectar agora",
    english: "English",
    portuguese: "Português",
    expired: "Este convite expirou ou já foi usado. Peça um novo link à equipe CaneOS.",
    missing: "Este link de convite é inválido.",
    connected: "A usina está conectada. A equipe CaneOS pode ler os talhões até a desconexão.",
    disconnected: "A conexão foi removida. Os tokens foram apagados.",
    manageTitle: "Gerenciar conexão da usina",
    manageLead: "Use esta página para encerrar o acesso de leitura do CaneOS.",
    orgs: "Organizações autorizadas",
    none: "Nenhuma organização vinculada ainda.",
    pending: "A John Deere ainda pede a conexão da organização. Conclua essa etapa para liberar os talhões.",
    reconnect: "A conexão precisa ser renovada. Peça um novo convite à equipe CaneOS.",
    confirm: "Confirmar organizações desta usina",
    confirmLead: "Escolha quais organizações autorizadas esta usina compartilha com o CaneOS. Uma organização não pode ficar ligada a duas usinas.",
    lang: "Idioma",
  },
  en: {
    title: "Connect the mill to CaneOS",
    durable:
      "CaneOS keeps read access to this mill's Operations Center until the connection is disconnected. Ending the browser session does not end that access.",
    readonly: "Access is read-only: organizations, farms, fields, and boundaries. There are no writes and no harvest or operations data.",
    connect: "Connect John Deere",
    disconnect: "Disconnect now",
    english: "English",
    portuguese: "Português",
    expired: "This invite has expired or was already used. Ask CaneOS staff for a new link.",
    missing: "This invite link is invalid.",
    connected: "The mill is connected. CaneOS staff can read fields until the connection is disconnected.",
    disconnected: "The connection was removed. Stored tokens were deleted.",
    manageTitle: "Manage the mill connection",
    manageLead: "Use this page to end CaneOS read access.",
    orgs: "Granted organizations",
    none: "No organizations are bound yet.",
    pending: "John Deere still needs the organization connection step. Finish that step to release fields.",
    reconnect: "This connection needs to be renewed. Ask CaneOS staff for a new invite.",
    confirm: "Confirm organizations for this mill",
    confirmLead: "Choose which granted organizations this mill shares with CaneOS. One organization cannot be bound to two mills.",
    lang: "Language",
  },
};

function layout(lang: MillLang, title: string, body: string): string {
  const t = COPY[lang];
  return `<!DOCTYPE html>
<html lang="${lang === "pt" ? "pt-BR" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light; --ink:#1c2416; --muted:#5c6754; --line:#d7dece; --bg:#f4f1e8; --card:#fffdf8; --green:#2f6b3a; }
    body { margin:0; font-family:"Segoe UI",sans-serif; background:var(--bg); color:var(--ink); }
    main { max-width:720px; margin:0 auto; padding:32px 20px 64px; }
    .brand { letter-spacing:.14em; font-size:12px; color:var(--green); font-weight:700; }
    .card { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:20px; }
    .warn { color:#8a3b2a; }
    .ok { color:var(--green); }
    .btn { appearance:none; border:0; background:var(--green); color:#fff; text-decoration:none; padding:10px 14px; border-radius:999px; font-weight:600; cursor:pointer; }
    .btn.danger { background:#8a3b2a; }
    .muted { color:var(--muted); }
    a { color:var(--green); }
  </style>
</head>
<body>
  <main>
    <div class="brand">CANEOS</div>
    ${body}
    <p class="muted">${escapeHtml(t.lang)}:
      <a href="?${lang === "pt" ? "" : ""}">${escapeHtml(t.portuguese)}</a>
    </p>
  </main>
</body>
</html>`;
}

export function millCopy(lang: MillLang) {
  return COPY[lang];
}

export function renderMillInvitePage(input: {
  lang: MillLang;
  millName: string;
  invite: string;
  error?: string;
  connected?: boolean;
  pending?: boolean;
  needsReconnect?: boolean;
  orgs?: { id: string; name: string }[];
  manageToken?: string;
  candidates?: { id: string; name: string; taken?: boolean }[];
}): string {
  const t = COPY[input.lang];
  const other = input.lang === "pt" ? "en" : "pt";
  const switchHref = input.manageToken
    ? `/connect/mill/manage?token=${encodeURIComponent(input.manageToken)}&lang=${other}`
    : `/connect/mill?invite=${encodeURIComponent(input.invite)}&lang=${other}`;
  const orgs = (input.orgs || [])
    .map((org) => `<li>${escapeHtml(org.name)} <code>${escapeHtml(org.id)}</code></li>`)
    .join("");
  const body = `
    <h1>${escapeHtml(input.manageToken ? t.manageTitle : t.title)}</h1>
    <p>${escapeHtml(input.millName)}</p>
    <section class="card">
      <p><strong>${escapeHtml(t.durable)}</strong></p>
      <p>${escapeHtml(t.readonly)}</p>
      ${input.error ? `<p class="warn">${escapeHtml(input.error)}</p>` : ""}
      ${input.connected ? `<p class="ok">${escapeHtml(t.connected)}</p>` : ""}
      ${input.pending ? `<p class="warn">${escapeHtml(t.pending)}</p>` : ""}
      ${input.needsReconnect ? `<p class="warn">${escapeHtml(t.reconnect)}</p>` : ""}
      <p>${escapeHtml(t.orgs)}</p>
      ${orgs ? `<ul>${orgs}</ul>` : `<p class="muted">${escapeHtml(t.none)}</p>`}
      ${
        input.candidates && input.candidates.length
          ? `<form method="post" action="/connect/mill/orgs">
               <p>${escapeHtml(t.confirmLead)}</p>
               ${input.candidates
                 .map(
                   (org) =>
                     `<label><input type="checkbox" name="org" value="${escapeHtml(org.id)}" ${org.taken ? "disabled" : "checked"}> ${escapeHtml(org.name)} <code>${escapeHtml(org.id)}</code></label><br>`,
                 )
                 .join("")}
               <input type="hidden" name="lang" value="${escapeHtml(input.lang)}">
               <p><button class="btn" type="submit">${escapeHtml(t.confirm)}</button></p>
             </form>`
          : ""
      }
      <p>
        ${
          input.connected || input.manageToken
            ? `<form method="post" action="/connect/mill/disconnect">
                 <input type="hidden" name="invite" value="${escapeHtml(input.invite)}">
                 <input type="hidden" name="manage" value="${escapeHtml(input.manageToken || "")}">
                 <input type="hidden" name="lang" value="${escapeHtml(input.lang)}">
                 <button class="btn danger" type="submit">${escapeHtml(t.disconnect)}</button>
               </form>`
            : `<a class="btn" href="/connect/mill/start?invite=${encodeURIComponent(input.invite)}&lang=${input.lang}">${escapeHtml(t.connect)}</a>`
        }
      </p>
      <p class="muted"><a href="${escapeHtml(switchHref)}">${escapeHtml(input.lang === "pt" ? t.english : t.portuguese)}</a></p>
    </section>`;
  return layout(input.lang, input.manageToken ? t.manageTitle : t.title, body);
}

export function renderMillMessage(lang: MillLang, title: string, message: string): string {
  return layout(lang, title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}
