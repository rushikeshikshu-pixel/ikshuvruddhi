# -*- coding: utf-8 -*-
"""John Deere Operations Center: OAuth connect and a dry-run-first Gangamai push.

Docs used (developer.deere.com, fetched for this integration):

- OAuth 2.0 authorization-code flow, including the well-known document
  https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/.well-known/oauth-authorization-server
  authorization endpoint .../v1/authorize, token endpoint .../v1/token,
  scopes ag3 (manage locations and production data) and offline_access
  (refresh token), and the organization connections step
  (GET /organizations, follow rel=connections on https://connections.deere.com).
  Access tokens expire after 12 hours. Refresh tokens expire after 365 days
  unused. Token requests use Content-Type application/x-www-form-urlencoded.
- Platform calls use Accept and, for JSON bodies, Content-Type
  application/vnd.deere.axiom.v3+json.
  https://developer.deere.com/dev-docs/fields
  https://developer.deere.com/dev-docs/boundaries
  https://developer.deere.com/dev-docs/farms
  https://developer.deere.com/dev-docs/map-layers
- Field create accepts a new or existing client/farm name.
  Boundary create uses sourceType "External" unless a license allows another
  value. Active boundaries are not replaced and nothing is deleted.
- Map layer upload sequence from the map-layers guide:
  POST .../fields/{fieldId}/mapLayerSummaries
  POST /mapLayerSummaries/{id}/mapLayers
  POST /mapLayers/{id}/fileResources
  PUT  /fileResources/{id}   (polygon shapefile zip, mimeType application/zip,
  DBF column zone_color as an 8-bit RGB code).

Token storage is a single sqlite row on local disk (JD_TOKEN_STORE, default
data/jd_oauth_tokens.sqlite). One Deere user per process. Render's free disk
is ephemeral, so a redeploy drops the tokens and the user must connect again.
Tokens and the client secret are never logged or returned.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import sqlite3
import struct
import sys
import time
import urllib.parse
import zipfile
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

try:
    from dotenv import load_dotenv

    load_dotenv()
except ImportError:
    pass

from ml.harvest_api_helper import PLANNING_STAMP

AXIOM = "application/vnd.deere.axiom.v3+json"
DEFAULT_API_BASE = "https://sandboxapi.deere.com/platform"
DEFAULT_AUTHORIZE_URL = "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/authorize"
DEFAULT_TOKEN_URL = "https://signin.johndeere.com/oauth2/aus78tnlaysMraFhC1t7/v1/token"
DEFAULT_REDIRECT_URI = "https://ikshuvruddhi.onrender.com/api/oem/jd/callback"
DEFAULT_SCOPES = "ag3 offline_access"
# ag3 covers fields, boundaries, and map-layer fileResources.
# The separate Files API scope ("files") is not requested: map-layer upload
# is documented under ag3, not under /files. Override with JD_SCOPES if a
# license check asks for more.
DEFAULT_TOKEN_STORE = os.path.join(ROOT, "data", "jd_oauth_tokens.sqlite")
BOUNDARY_GEOJSON = os.path.join(ROOT, "web", "downloads", "gangamai_28847_plot_boundaries.geojson")
CCS_CSV = os.path.join(ROOT, "web", "downloads", "Gangamai_Unharvested_Plots_Pol_Brix_CCS_04Nov2026.csv")
CLIENT_NAME = "Gangamai Sugar"
FIELD_PREFIX = "Gangamai "
BOUNDARY_SUFFIX = " boundary"
MAP_LAYER_TITLE = "Gangamai harvest priority"
STATE_TTL_SECONDS = 600
TOKEN_SKEW_SECONDS = 120
ACCESS_TOKEN_FALLBACK_SECONDS = 12 * 3600
SAMPLE_CAP = 5

# Rank quantile from the top of the predicted-CCS list. Rank 1 is cut first.
_BANDS = (
    (0.20, "Cut first", (27, 158, 119), "#1B9E77"),
    (0.40, "Cut soon", (49, 163, 84), "#31A354"),
    (0.60, "Mid queue", (254, 196, 79), "#FEC44F"),
    (0.80, "Later", (252, 141, 89), "#FC8D59"),
    (1.01, "Hold", (215, 48, 39), "#D73027"),
)

_SECRET_RE = re.compile(
    r'(?i)("?(?:access_token|refresh_token|client_secret|id_token)"?\s*[:=]\s*"?)([^"\s,}]+)'
)
_ORG_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_WGS84_PRJ = (
    'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],'
    'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]'
)

_CATALOG = None


class PushRefused(Exception):
    """The caller asked for something the safety checks will not do."""


class OAuthError(Exception):
    """Authorization failed before any token was stored, or the state was bad."""


class DeereApiError(Exception):
    """Operations Center returned an error. The message is redacted."""


def redact(text):
    return _SECRET_RE.sub(r"\1<redacted>", text or "")


def _eq(left, right):
    if not isinstance(left, str) or not isinstance(right, str):
        return False
    if len(left) != len(right):
        return False
    return hmac.compare_digest(left, right)


def _env(name, default=None):
    value = os.environ.get(name)
    if value is None or value.strip() == "":
        return default
    return value.strip()


def api_base():
    return _env("JD_API_BASE", DEFAULT_API_BASE).rstrip("/")


def authorize_url():
    return _env("JD_AUTHORIZE_URL", DEFAULT_AUTHORIZE_URL)


def token_url():
    return _env("JD_TOKEN_URL", DEFAULT_TOKEN_URL)


def redirect_uri():
    return _env("JD_REDIRECT_URI", DEFAULT_REDIRECT_URI)


def connections_redirect_uri():
    explicit = _env("JD_CONNECTIONS_REDIRECT_URI")
    if explicit:
        return explicit
    redir = redirect_uri()
    if redir.endswith("/callback"):
        return redir[: -len("/callback")] + "/connected"
    return redir


def scopes():
    return _env("JD_SCOPES", DEFAULT_SCOPES)


def client_id():
    value = _env("JD_CLIENT_ID")
    if not value:
        raise OAuthError("JD_CLIENT_ID is not set")
    return value


def client_secret():
    value = _env("JD_CLIENT_SECRET")
    if not value:
        raise OAuthError("JD_CLIENT_SECRET is not set")
    return value


def token_store_path():
    return _env("JD_TOKEN_STORE", DEFAULT_TOKEN_STORE)


def validate_org_id(org_id):
    if not isinstance(org_id, str) or not org_id.strip():
        raise PushRefused("A real push requires an explicit orgId")
    org_id = org_id.strip()
    if not _ORG_RE.fullmatch(org_id):
        raise PushRefused("orgId may contain only letters, digits, '_' and '-'")
    return org_id


def push_token_matches(header_value):
    expected = _env("JD_PUSH_TOKEN")
    if not expected or not header_value:
        return False
    return _eq(header_value.strip(), expected)


def _parse_limit(limit):
    if limit is None or limit == "":
        return None
    try:
        number = int(limit)
    except (TypeError, ValueError):
        raise PushRefused("limit must be a positive integer")
    if number < 1:
        raise PushRefused("limit must be a positive integer")
    return number


def _connect():
    path = token_store_path()
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS oauth_states (
            state TEXT PRIMARY KEY,
            created_at REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS oauth_token (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            access_token TEXT NOT NULL,
            refresh_token TEXT,
            expires_at REAL NOT NULL,
            token_type TEXT,
            scope TEXT,
            updated_at REAL NOT NULL
        )
        """
    )
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return conn


def issue_state():
    state = secrets.token_urlsafe(32)
    now = time.time()
    with _connect() as conn:
        conn.execute("DELETE FROM oauth_states WHERE created_at < ?", (now - STATE_TTL_SECONDS,))
        conn.execute("INSERT INTO oauth_states (state, created_at) VALUES (?, ?)", (state, now))
    return state


def consume_state(state):
    if not isinstance(state, str) or not state:
        return False
    now = time.time()
    with _connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM oauth_states WHERE created_at < ?", (now - STATE_TTL_SECONDS,))
        row = conn.execute("SELECT state FROM oauth_states WHERE state = ?", (state,)).fetchone()
        if row is None or not _eq(row["state"], state):
            return False
        conn.execute("DELETE FROM oauth_states WHERE state = ?", (state,))
    return True


def _save_token(access_token, refresh_token, expires_in, token_type, scope, previous_refresh=None):
    if not access_token:
        raise DeereApiError("Token response did not include an access token")
    try:
        lifetime = int(expires_in)
    except (TypeError, ValueError):
        lifetime = ACCESS_TOKEN_FALLBACK_SECONDS
    if lifetime < 1:
        lifetime = ACCESS_TOKEN_FALLBACK_SECONDS
    if not refresh_token:
        refresh_token = previous_refresh
    now = time.time()
    with _connect() as conn:
        conn.execute("DELETE FROM oauth_token")
        conn.execute(
            """
            INSERT INTO oauth_token
                (id, access_token, refresh_token, expires_at, token_type, scope, updated_at)
            VALUES (1, ?, ?, ?, ?, ?, ?)
            """,
            (access_token, refresh_token, now + lifetime, token_type or "Bearer", scope, now),
        )


def read_token():
    with _connect() as conn:
        row = conn.execute("SELECT * FROM oauth_token WHERE id = 1").fetchone()
    if row is None:
        return None
    return dict(row)


def _public_token_view(row):
    if not row:
        return {"connected": False, "has_refresh_token": False, "expires_at": None, "scope": None}
    expires = datetime.fromtimestamp(row["expires_at"], tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "connected": True,
        "has_refresh_token": bool(row.get("refresh_token")),
        "expires_at": expires,
        "scope": row.get("scope"),
    }


def build_authorize_redirect():
    """Return the Deere authorize URL. The state is stored server-side first."""
    state = issue_state()
    query = urllib.parse.urlencode(
        {
            "response_type": "code",
            "client_id": client_id(),
            "redirect_uri": redirect_uri(),
            "scope": scopes(),
            "state": state,
        },
        quote_via=urllib.parse.quote,
    )
    return authorize_url() + "?" + query


def _token_form(session, fields):
    response = session.request(
        "POST",
        token_url(),
        headers={
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        data=urllib.parse.urlencode(fields),
        timeout=60,
        allow_redirects=False,
    )
    status = getattr(response, "status_code", 0)
    payload = _json_body(response)
    if status != 200 or not isinstance(payload, dict):
        snippet = redact(getattr(response, "text", "") or "")[:400]
        raise DeereApiError("Token endpoint returned HTTP %s. %s" % (status, snippet))
    return payload


def exchange_code(code, session):
    payload = _token_form(
        session,
        {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri(),
            "client_id": client_id(),
            "client_secret": client_secret(),
        },
    )
    _save_token(
        payload.get("access_token"),
        payload.get("refresh_token"),
        payload.get("expires_in"),
        payload.get("token_type"),
        payload.get("scope"),
    )
    view = _public_token_view(read_token())
    view["expires_in"] = payload.get("expires_in")
    return view


def refresh_tokens(session, row=None):
    row = row or read_token()
    if not row or not row.get("refresh_token"):
        raise OAuthError("No refresh token is stored. Connect the Deere account again.")
    payload = _token_form(
        session,
        {
            "grant_type": "refresh_token",
            "refresh_token": row["refresh_token"],
            "redirect_uri": redirect_uri(),
            "scope": scopes(),
            "client_id": client_id(),
            "client_secret": client_secret(),
        },
    )
    _save_token(
        payload.get("access_token"),
        payload.get("refresh_token"),
        payload.get("expires_in"),
        payload.get("token_type"),
        payload.get("scope") or row.get("scope"),
        previous_refresh=row.get("refresh_token"),
    )
    return _public_token_view(read_token())


def finish_oauth_callback(code, state, session, error=None, error_description=None):
    if error:
        detail = redact(error_description or error)[:200]
        raise OAuthError("Deere did not authorize the connection (%s)" % detail)
    if not code or not state:
        raise OAuthError("Missing code or state")
    if not consume_state(state):
        raise OAuthError("Invalid or expired state. Start the connection again.")
    public = exchange_code(code, session)
    redirect = None
    try:
        redirect = connections_redirect_for(session)
    except DeereApiError:
        redirect = None
    public["connections_redirect"] = redirect
    return public


def _json_body(response):
    text = getattr(response, "text", "") or ""
    if not str(text).strip():
        return None
    try:
        return response.json()
    except Exception:
        return None


def _header(response, name):
    headers = getattr(response, "headers", None) or {}
    for key, value in headers.items():
        if str(key).lower() == name.lower():
            return value
    return None


def _values(payload):
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict) and isinstance(payload.get("values"), list):
        return payload["values"]
    return []


def _link(payload, rel):
    if not isinstance(payload, dict):
        return None
    for link in payload.get("links") or []:
        if isinstance(link, dict) and link.get("rel") == rel and link.get("uri"):
            return link["uri"]
    return None


def _same_api_host(url):
    parsed = urllib.parse.urlparse(url)
    base = urllib.parse.urlparse(api_base())
    return parsed.scheme == "https" and parsed.hostname and parsed.hostname == base.hostname


def _id_from_location(response, payload):
    if isinstance(payload, dict) and payload.get("id"):
        return str(payload["id"])
    location = _header(response, "Location")
    if not location:
        return None
    path = urllib.parse.urlparse(location).path.rstrip("/")
    if not path:
        return None
    return path.split("/")[-1]


class DeereClient:
    """Bearer calls against the configured platform host. No DELETE method."""

    def __init__(self, session):
        self.session = session

    def _access_token(self):
        row = read_token()
        if not row:
            raise PushRefused("No Deere connection. Open /api/oem/jd/connect first.")
        if row["expires_at"] <= time.time() + TOKEN_SKEW_SECONDS:
            refresh_tokens(self.session, row)
            row = read_token()
        return row["access_token"]

    def request(self, method, url, json_body=None, content=None, content_type=None):
        if not _same_api_host(url):
            raise DeereApiError("Refusing to send the Deere token to %s" % urllib.parse.urlparse(url).hostname)
        headers = {"Accept": AXIOM, "Authorization": "Bearer " + self._access_token()}
        data = None
        if content is not None:
            data = content
            headers["Content-Type"] = content_type or "application/octet-stream"
        elif json_body is not None:
            # Pass raw bytes so the library cannot replace the Deere media type
            # with application/json. Docs require application/vnd.deere.axiom.v3+json.
            data = json.dumps(json_body).encode("utf-8")
            headers["Content-Type"] = AXIOM
        response = self.session.request(
            method,
            url,
            headers=headers,
            data=data,
            timeout=60,
            allow_redirects=False,
        )
        status = getattr(response, "status_code", 0)
        if status < 200 or status >= 300:
            snippet = redact(getattr(response, "text", "") or "")[:400]
            raise DeereApiError("%s %s returned HTTP %s. %s" % (method, urllib.parse.urlparse(url).path, status, snippet))
        return response

    def get_json(self, url):
        return _json_body(self.request("GET", url))

    def post_json(self, url, body):
        response = self.request("POST", url, json_body=body)
        payload = _json_body(response)
        return response, payload

    def iter_values(self, url):
        seen = set()
        while url and url not in seen and len(seen) < 5000:
            if not _same_api_host(url):
                break
            seen.add(url)
            payload = self.get_json(url)
            for item in _values(payload):
                yield item
            nxt = _link(payload, "nextPage")
            if not nxt or not _same_api_host(nxt):
                break
            url = nxt


def list_organizations(session):
    client = DeereClient(session)
    url = api_base() + "/organizations?itemLimit=100"
    return list(client.iter_values(url))


def connections_redirect_for(session):
    """Browser URL for the organization-consent step, or None when already granted."""
    for org in list_organizations(session):
        links = org.get("links") if isinstance(org, dict) else None
        for link in links or []:
            if not isinstance(link, dict) or link.get("rel") != "connections":
                continue
            uri = link.get("uri") or ""
            parsed = urllib.parse.urlparse(uri)
            if parsed.scheme != "https" or parsed.hostname != "connections.deere.com":
                continue
            query = urllib.parse.parse_qs(parsed.query)
            query["redirect_uri"] = [connections_redirect_uri()]
            flat = {key: values[0] for key, values in query.items() if values}
            return urllib.parse.urlunparse(parsed._replace(query=urllib.parse.urlencode(flat)))
    return None


def connection_status(session=None):
    row = read_token()
    view = _public_token_view(row)
    view["organizations"] = []
    if not row or session is None:
        return view
    try:
        if row["expires_at"] <= time.time() + TOKEN_SKEW_SECONDS:
            refresh_tokens(session, row)
        orgs = list_organizations(session)
    except (DeereApiError, OAuthError) as exc:
        view["organizations_error"] = redact(str(exc))[:300]
        return view
    public_orgs = []
    for org in orgs:
        if not isinstance(org, dict):
            continue
        rels = {link.get("rel") for link in (org.get("links") or []) if isinstance(link, dict)}
        public_orgs.append(
            {
                "id": org.get("id"),
                "name": org.get("name"),
                "needs_connection": "connections" in rels,
            }
        )
    view["organizations"] = public_orgs
    return view


def _plot_sort_key(plot_no):
    try:
        return (0, int(plot_no))
    except (TypeError, ValueError):
        return (1, str(plot_no))


def load_catalog(boundary_path=None, ccs_path=None):
    """Join GeoJSON rings to predicted_ccs_pct. Plots missing either side are dropped."""
    import csv

    boundary_path = boundary_path or BOUNDARY_GEOJSON
    ccs_path = ccs_path or CCS_CSV
    predicted = {}
    ccs_rows = 0
    unparsed = 0
    with open(ccs_path, newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle)
        fields = reader.fieldnames or []
        for required in ("Plot No", "predicted_ccs_pct"):
            if required not in fields:
                raise PushRefused("CCS file %s is missing column %s" % (os.path.basename(ccs_path), required))
        for row in reader:
            ccs_rows += 1
            plot_no = str(row.get("Plot No") or "").strip()
            if not plot_no:
                unparsed += 1
                continue
            try:
                ccs = float(str(row.get("predicted_ccs_pct")).strip())
            except (TypeError, ValueError):
                unparsed += 1
                continue
            predicted[plot_no] = {
                "predicted_ccs_pct": ccs,
                "village": str(row.get("Village") or "").strip(),
                "farmer": str(row.get("Farmer Name") or "").strip(),
            }

    with open(boundary_path, encoding="utf-8") as handle:
        geojson = json.load(handle)
    features = geojson.get("features") or []
    boundary_count = len(features)
    joined = []
    seen = set()
    for feature in features:
        props = feature.get("properties") or {}
        plot_no = str(props.get("plotNo") or "").strip()
        info = predicted.get(plot_no)
        geometry = feature.get("geometry") or {}
        coordinates = geometry.get("coordinates") or []
        if not info or geometry.get("type") != "Polygon" or not coordinates:
            continue
        ring = coordinates[0]
        if not isinstance(ring, list) or len(ring) < 4:
            continue
        points = []
        for pair in ring:
            if not isinstance(pair, (list, tuple)) or len(pair) < 2:
                points = []
                break
            points.append((float(pair[0]), float(pair[1])))
        if len(points) < 4 or plot_no in seen:
            continue
        seen.add(plot_no)
        joined.append(
            {
                "plot_no": plot_no,
                "predicted_ccs_pct": info["predicted_ccs_pct"],
                "village": info["village"],
                "farmer": info["farmer"],
                "ring": points,
            }
        )

    joined.sort(key=lambda plot: (-plot["predicted_ccs_pct"], _plot_sort_key(plot["plot_no"])))
    total = len(joined)
    for index, plot in enumerate(joined, start=1):
        plot["harvest_rank"] = index
        plot["harvest_band"] = priority_band(index, total)
    return {
        "plots": joined,
        "boundary_features": boundary_count,
        "ccs_rows": ccs_rows,
        "ccs_unparsed": unparsed,
        "joined": total,
        "boundary_without_predicted_ccs": boundary_count - total,
        "predicted_ccs_without_boundary": len(predicted) - total,
        "boundary_file": os.path.basename(boundary_path),
        "ccs_file": os.path.basename(ccs_path),
    }


def get_catalog():
    global _CATALOG
    if _CATALOG is None:
        _CATALOG = load_catalog()
    return _CATALOG


def priority_band(rank, total):
    fraction = 0.0 if total <= 1 else (rank - 1) / float(total)
    chosen = _BANDS[-1]
    for band in _BANDS:
        if fraction < band[0]:
            chosen = band
            break
    _limit, label, rgb, hex_color = chosen
    return {
        "label": label,
        "rgb": rgb,
        "hex": hex_color,
        "zone_color": "(%d, %d, %d)" % rgb,
    }


def field_name(plot):
    return FIELD_PREFIX + plot["plot_no"]


def boundary_name(plot):
    return field_name(plot) + BOUNDARY_SUFFIX


def farm_name(plot):
    return plot.get("village") or "Gangamai"


def field_body(plot, farm_id=None):
    farm = {"id": farm_id} if farm_id else {"name": farm_name(plot)}
    return {
        "name": field_name(plot),
        "archived": False,
        "farms": {"farms": [farm]},
        "clients": {"clients": [{"name": CLIENT_NAME}]},
    }


def boundary_body(plot):
    # GeoJSON rings are [lon, lat]. Deere points are lat/lon.
    # https://developer.deere.com/dev-docs/boundaries  (sourceType External)
    points = []
    for lon, lat in plot["ring"]:
        points.append({"@type": "Point", "lat": lat, "lon": lon})
    return {
        "@type": "Boundary",
        "name": boundary_name(plot),
        "sourceType": "External",
        "multipolygons": [
            {
                "@type": "Polygon",
                "rings": [
                    {
                        "@type": "Ring",
                        "points": points,
                        "type": "exterior",
                        "passable": True,
                    }
                ],
            }
        ],
        "active": True,
        "archived": False,
        "irrigated": False,
    }


def _extent(plot):
    lons = [pair[0] for pair in plot["ring"]]
    lats = [pair[1] for pair in plot["ring"]]
    return {
        "minimumLatitude": min(lats),
        "maximumLatitude": max(lats),
        "minimumLongitude": min(lons),
        "maximumLongitude": max(lons),
    }


def _owning_link(org_id):
    return [{"rel": "owningOrganization", "uri": "%s/organizations/%s" % (api_base(), org_id)}]


def map_layer_summary_body(plot, org_id, now=None):
    now = now or datetime.now(timezone.utc)
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    text = (
        "Predicted CCS harvest rank for Gangamai plot %s. "
        "Rank 1 is the highest predicted CCS (%.2f%%, %s). %s"
        % (plot["plot_no"], plot["predicted_ccs_pct"], plot["harvest_band"]["label"], PLANNING_STAMP)
    )
    return {
        "links": _owning_link(org_id),
        "title": MAP_LAYER_TITLE,
        "text": text,
        "mapType": "OTHER",
        "metadata": [
            {"name": "plot_no", "value": plot["plot_no"]},
            {"name": "predicted_ccs_pct", "value": "%.2f" % plot["predicted_ccs_pct"]},
            {"name": "harvest_rank", "value": str(plot["harvest_rank"])},
            {"name": "source", "value": "predicted_ccs_pct from " + os.path.basename(CCS_CSV)},
        ],
        "dateCreated": stamp,
    }


def map_layer_body(plot, org_id):
    # unitId "1" appears in a map-layers sample response. The create example's
    # seeds1ha-1 unit is a seeding rate and would mislabel a CCS rank.
    # https://developer.deere.com/dev-docs/map-layers  (Legend Details: min inclusive, max exclusive)
    rank = plot["harvest_rank"]
    band = plot["harvest_band"]
    return {
        "links": _owning_link(org_id),
        "title": "CCS rank %s" % rank,
        "text": "Predicted CCS %.2f%%. %s. %s" % (plot["predicted_ccs_pct"], band["label"], PLANNING_STAMP),
        "metadata": [
            {"name": "plot_no", "value": plot["plot_no"]},
            {"name": "predicted_ccs_pct", "value": "%.2f" % plot["predicted_ccs_pct"]},
            {"name": "harvest_rank", "value": str(rank)},
        ],
        "extent": _extent(plot),
        "legends": {
            "unitId": "1",
            "ranges": [
                {
                    "label": "Rank %s · CCS %.2f · %s" % (rank, plot["predicted_ccs_pct"], band["label"]),
                    "minimum": rank,
                    "maximum": rank + 1,
                    "hexColor": band["hex"],
                    "percent": 100.0,
                }
            ],
        },
    }


def file_resource_body(plot, org_id, now=None):
    now = now or datetime.now(timezone.utc)
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    return {
        "links": _owning_link(org_id),
        "mimeType": "application/zip",
        "metadata": [{"name": "filename", "value": "gangamai_%s_harvest_priority.zip" % plot["plot_no"]}],
        "timestamp": stamp,
    }


def _dbf(fields, rows):
    now = datetime.now(timezone.utc)
    record_length = 1 + sum(field[2] for field in fields)
    header_length = 32 + 32 * len(fields) + 1
    buffer = bytearray()
    buffer += struct.pack("<B", 3)
    buffer += struct.pack("<3B", now.year - 1900, now.month, now.day)
    buffer += struct.pack("<I", len(rows))
    buffer += struct.pack("<HH", header_length, record_length)
    buffer += b"\x00" * 20
    for name, kind, size, decimals in fields:
        buffer += name.encode("ascii")[:11].ljust(11, b"\x00")
        buffer += kind.encode("ascii")
        buffer += struct.pack("<I", 0)
        buffer += struct.pack("<BB", size, decimals)
        buffer += b"\x00" * 14
    buffer += b"\x0d"
    for values in rows:
        record = bytearray(b" ")
        for (name, kind, size, decimals), value in zip(fields, values):
            if kind == "C":
                raw = str(value).encode("ascii", "replace")[:size]
                record += raw.ljust(size)
            else:
                text = ("%.*f" % (decimals, float(value))) if decimals else str(int(value))
                record += text[-size:].rjust(size).encode("ascii")
        buffer += record
    buffer += b"\x1a"
    return bytes(buffer)


def harvest_priority_shapefile(plot):
    """One-polygon shapefile zip. zone_color is the column Deere documents for map-layer color."""
    ring = [(float(lon), float(lat)) for lon, lat in plot["ring"]]
    xs = [point[0] for point in ring]
    ys = [point[1] for point in ring]
    xmin, ymin, xmax, ymax = min(xs), min(ys), max(xs), max(ys)
    content = struct.pack("<i", 5)
    content += struct.pack("<4d", xmin, ymin, xmax, ymax)
    content += struct.pack("<ii", 1, len(ring))
    content += struct.pack("<i", 0)
    for lon, lat in ring:
        content += struct.pack("<2d", lon, lat)
    record = struct.pack(">ii", 1, len(content) // 2) + content
    file_words = (100 + len(record)) // 2

    def _header(words):
        header = struct.pack(">i", 9994)
        header += struct.pack(">5i", 0, 0, 0, 0, 0)
        header += struct.pack(">i", words)
        header += struct.pack("<ii", 1000, 5)
        header += struct.pack("<4d", xmin, ymin, xmax, ymax)
        header += struct.pack("<4d", 0.0, 0.0, 0.0, 0.0)
        return header

    shp = _header(file_words) + record
    shx = _header((100 + 8) // 2) + struct.pack(">ii", 50, len(content) // 2)
    dbf = _dbf(
        (
            ("zone_color", "C", 20, 0),
            ("ccs_rank", "N", 8, 0),
            ("pred_ccs", "N", 8, 2),
            ("plot_no", "C", 16, 0),
        ),
        [(plot["harvest_band"]["zone_color"], plot["harvest_rank"], plot["predicted_ccs_pct"], plot["plot_no"])],
    )
    blob = io.BytesIO()
    with zipfile.ZipFile(blob, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("gangamai_harvest_priority.shp", shp)
        archive.writestr("gangamai_harvest_priority.shx", shx)
        archive.writestr("gangamai_harvest_priority.dbf", dbf)
        archive.writestr("gangamai_harvest_priority.prj", _WGS84_PRJ)
    data = blob.getvalue()
    return data


def build_plot_calls(plot, org_id, now=None):
    """Exact JSON bodies a first-time push sends. fieldId is assigned by Deere."""
    base = api_base()
    org = org_id
    field_url = "%s/organizations/%s/fields" % (base, org)
    boundary_url = "%s/organizations/%s/fields/{fieldId}/boundaries" % (base, org)
    summary_url = "%s/organizations/%s/fields/{fieldId}/mapLayerSummaries" % (base, org)
    layer_url = "%s/mapLayerSummaries/{mapLayerSummaryId}/mapLayers" % base
    file_url = "%s/mapLayers/{mapLayerId}/fileResources" % base
    upload_url = "%s/fileResources/{fileResourceId}" % base
    shapefile = harvest_priority_shapefile(plot)
    json_headers = {"Accept": AXIOM, "Content-Type": AXIOM}
    return [
        {
            "method": "POST",
            "url": field_url,
            "headers": dict(json_headers),
            "json": field_body(plot),
            "when": "No field is already named %s" % field_name(plot),
        },
        {
            "method": "POST",
            "url": boundary_url,
            "headers": dict(json_headers),
            "json": boundary_body(plot),
            "when": "The field has no boundary yet. An existing boundary is left in place.",
        },
        {
            "method": "POST",
            "url": summary_url,
            "headers": dict(json_headers),
            "json": map_layer_summary_body(plot, org, now=now),
            "when": "The field has no map layer summary titled %s" % MAP_LAYER_TITLE,
        },
        {
            "method": "POST",
            "url": layer_url,
            "headers": dict(json_headers),
            "json": map_layer_body(plot, org),
            "when": "After the summary is created",
        },
        {
            "method": "POST",
            "url": file_url,
            "headers": dict(json_headers),
            "json": file_resource_body(plot, org, now=now),
            "when": "After the map layer is created",
        },
        {
            "method": "PUT",
            "url": upload_url,
            "headers": {"Accept": AXIOM, "Content-Type": "application/zip"},
            "body_sha256": hashlib.sha256(shapefile).hexdigest(),
            "body_bytes": len(shapefile),
            "filename": "gangamai_%s_harvest_priority.zip" % plot["plot_no"],
            "zone_color": plot["harvest_band"]["zone_color"],
            "when": "Shapefile bytes. Authorization Bearer token is sent and not printed.",
        },
    ]


def _source_block(catalog):
    return {
        "boundaries": catalog["boundary_file"],
        "predicted_ccs": catalog["ccs_file"],
        "predicted_ccs_column": "predicted_ccs_pct",
        "boundary_features": catalog["boundary_features"],
        "ccs_rows": catalog["ccs_rows"],
        "joined_plots": catalog["joined"],
        "excluded_boundary_without_predicted_ccs": catalog["boundary_without_predicted_ccs"],
        "excluded_predicted_ccs_without_boundary": catalog["predicted_ccs_without_boundary"],
        "ccs_rows_unparsed": catalog["ccs_unparsed"],
        "ranking": "predicted_ccs_pct descending; rank 1 is the highest CCS; equal CCS breaks by plot number ascending",
        "payment_stamp": PLANNING_STAMP,
    }


def push_gangamai(org_id=None, execute=False, limit=None, sample=2, session=None, catalog=None, now=None):
    """Dry-run unless execute is true and org_id is set. Never deletes Deere data."""
    selected_limit = _parse_limit(limit)
    try:
        sample_n = int(sample)
    except (TypeError, ValueError):
        sample_n = 2
    sample_n = max(0, min(SAMPLE_CAP, sample_n))
    org = None
    if org_id not in (None, ""):
        org = validate_org_id(org_id)
    if execute and not org:
        raise PushRefused("A real push requires an explicit orgId")
    catalog = catalog or get_catalog()
    plots = catalog["plots"]
    if selected_limit is not None:
        plots = plots[:selected_limit]

    sample_payloads = [build_plot_calls(plot, org or "{orgId}", now=now) for plot in plots[:sample_n]]
    result = {
        "dry_run": not execute,
        "execute": bool(execute),
        "org_id": org,
        "api_base": api_base(),
        "sources": _source_block(catalog),
        "plot_count_selected": len(plots),
        "sample_payloads": sample_payloads,
        "authorization_header": "Bearer <stored access token, not shown>",
        "deletes": 0,
    }
    if not execute:
        if session is not None:
            # Dry-run must not touch the network even if a session was passed.
            pass
        return result

    if session is None:
        import requests

        session = requests.Session()
    client = DeereClient(session)
    base = api_base()
    farms = {}
    for farm in client.iter_values("%s/organizations/%s/farms?itemLimit=100" % (base, org)):
        name = farm.get("name") if isinstance(farm, dict) else None
        if name and name not in farms and farm.get("id"):
            farms[name] = str(farm["id"])
    fields = {}
    for field in client.iter_values("%s/organizations/%s/fields?itemLimit=100" % (base, org)):
        name = field.get("name") if isinstance(field, dict) else None
        if name and name not in fields and field.get("id"):
            fields[name] = str(field["id"])

    summary = {
        "fields_created": 0,
        "fields_reused": 0,
        "boundaries_created": 0,
        "boundaries_reused": 0,
        "boundaries_left_existing": 0,
        "map_layers_created": 0,
        "map_layers_reused": 0,
        "errors": 0,
    }
    error_messages = []
    for plot in plots:
        try:
            _push_one(client, org, plot, farms, fields, summary)
        except (DeereApiError, PushRefused, OAuthError) as exc:
            summary["errors"] += 1
            if len(error_messages) < 20:
                error_messages.append({"plot_no": plot["plot_no"], "error": redact(str(exc))[:300]})
    result["write_summary"] = summary
    result["write_errors"] = error_messages
    return result


def _push_one(client, org, plot, farms, fields, summary):
    base = api_base()
    name = field_name(plot)
    field_id = fields.get(name)
    if field_id:
        summary["fields_reused"] += 1
    else:
        farm_id = farms.get(farm_name(plot))
        response, payload = client.post_json("%s/organizations/%s/fields" % (base, org), field_body(plot, farm_id=farm_id))
        field_id = _id_from_location(response, payload)
        if not field_id:
            raise DeereApiError("Field create for plot %s did not return an id" % plot["plot_no"])
        fields[name] = field_id
        summary["fields_created"] += 1

    boundaries = list(
        client.iter_values("%s/organizations/%s/fields/%s/boundaries?itemLimit=100" % (base, org, field_id))
    )
    names = {item.get("name") for item in boundaries if isinstance(item, dict)}
    if boundary_name(plot) in names:
        summary["boundaries_reused"] += 1
    elif boundaries:
        summary["boundaries_left_existing"] += 1
    else:
        client.post_json(
            "%s/organizations/%s/fields/%s/boundaries" % (base, org, field_id),
            boundary_body(plot),
        )
        summary["boundaries_created"] += 1

    summaries = list(
        client.iter_values(
            "%s/organizations/%s/fields/%s/mapLayerSummaries?includePartialSummaries=true&itemLimit=100"
            % (base, org, field_id)
        )
    )
    if any(isinstance(item, dict) and item.get("title") == MAP_LAYER_TITLE for item in summaries):
        summary["map_layers_reused"] += 1
        return

    response, payload = client.post_json(
        "%s/organizations/%s/fields/%s/mapLayerSummaries" % (base, org, field_id),
        map_layer_summary_body(plot, org),
    )
    summary_id = _id_from_location(response, payload)
    if not summary_id:
        raise DeereApiError("Map layer summary for plot %s did not return an id" % plot["plot_no"])
    response, payload = client.post_json(
        "%s/mapLayerSummaries/%s/mapLayers" % (base, summary_id),
        map_layer_body(plot, org),
    )
    layer_id = _id_from_location(response, payload)
    if not layer_id:
        raise DeereApiError("Map layer for plot %s did not return an id" % plot["plot_no"])
    response, payload = client.post_json(
        "%s/mapLayers/%s/fileResources" % (base, layer_id),
        file_resource_body(plot, org),
    )
    file_id = _id_from_location(response, payload)
    if not file_id:
        raise DeereApiError("File resource for plot %s did not return an id" % plot["plot_no"])
    client.request(
        "PUT",
        "%s/fileResources/%s" % (base, file_id),
        content=harvest_priority_shapefile(plot),
        content_type="application/zip",
    )
    summary["map_layers_created"] += 1


def success_html():
    return (
        "<!doctype html><meta charset=\"utf-8\"><title>John Deere connected</title>"
        "<p>The John Deere account is connected. Tokens stay on this server and are not shown.</p>"
        "<p>If Operations Center asked you to pick an organization, finish that step, then run a dry-run "
        "and only then a push to a <strong>test</strong> organization.</p>"
        "<p><a href=\"/api/oem/jd/status\">Connection status</a></p>"
    )


def failure_html(message):
    safe = redact(message or "Connection failed").replace("<", "").replace(">", "")[:300]
    return (
        "<!doctype html><meta charset=\"utf-8\"><title>John Deere connection failed</title>"
        "<p>%s</p><p><a href=\"/api/oem/jd/connect\">Try again</a></p>" % safe
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description="Dry-run or push Gangamai plots to a John Deere test organization.")
    parser.add_argument("--execute", action="store_true", help="Write to Operations Center. Default is dry-run.")
    parser.add_argument("--org-id", default=None, help="Operations Center organization id. Required with --execute.")
    parser.add_argument("--limit", type=int, default=None, help="Only the first N plots in harvest-rank order.")
    parser.add_argument("--sample", type=int, default=1, help="How many exact payloads to print (max 5).")
    args = parser.parse_args(argv)
    try:
        result = push_gangamai(org_id=args.org_id, execute=args.execute, limit=args.limit, sample=args.sample)
    except (PushRefused, OAuthError, DeereApiError) as exc:
        print(redact(str(exc)))
        return 2
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
