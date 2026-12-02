# -*- coding: utf-8 -*-
"""John Deere OAuth, Gangamai payload build, and dry-run. No network and no credentials."""

import io
import json
import os
import struct
import tempfile
import time
import unittest
import urllib.parse
import zipfile

import requests

from ml.john_deere_oc import (
    AXIOM,
    DeereApiError,
    DeereClient,
    OAuthError,
    PushRefused,
    _save_token,
    boundary_body,
    build_authorize_redirect,
    build_plot_calls,
    consume_state,
    exchange_code,
    finish_oauth_callback,
    harvest_priority_shapefile,
    load_catalog,
    priority_band,
    push_gangamai,
    push_token_matches,
    read_token,
    refresh_tokens,
    main,
)


class _Response:
    def __init__(self, status, payload=None, headers=None, text=None):
        self.status_code = status
        self._payload = payload
        self.headers = headers or {}
        if text is None:
            self.text = "" if payload is None else json.dumps(payload)
        else:
            self.text = text

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


class _Session:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def request(self, method, url, headers=None, data=None, timeout=None, allow_redirects=None, **kwargs):
        self.calls.append({"method": method, "url": url, "headers": headers or {}, "data": data})
        if method == "DELETE":
            raise AssertionError("DELETE is not allowed")
        return self.handler(method, url, headers or {}, data)


def _tiny_files(directory):
    geo = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"plotNo": "2"},
                "geometry": {"type": "Polygon", "coordinates": [[[74.1, 19.1], [74.2, 19.1], [74.2, 19.2], [74.1, 19.2], [74.1, 19.1]]]},
            },
            {
                "type": "Feature",
                "properties": {"plotNo": "10"},
                "geometry": {"type": "Polygon", "coordinates": [[[75.1, 19.4], [75.2, 19.4], [75.2, 19.5], [75.1, 19.5], [75.1, 19.4]]]},
            },
            {
                "type": "Feature",
                "properties": {"plotNo": "9"},
                "geometry": {"type": "Polygon", "coordinates": [[[73.1, 18.1], [73.2, 18.1], [73.2, 18.2], [73.1, 18.2], [73.1, 18.1]]]},
            },
            {
                "type": "Feature",
                "properties": {"plotNo": "3"},
                "geometry": {"type": "Polygon", "coordinates": [[[73.3, 18.3], [73.4, 18.3], [73.4, 18.4], [73.3, 18.4], [73.3, 18.3]]]},
            },
        ],
    }
    boundary = os.path.join(directory, "bounds.geojson")
    ccs = os.path.join(directory, "ccs.csv")
    with open(boundary, "w", encoding="utf-8") as handle:
        json.dump(geo, handle)
    with open(ccs, "w", encoding="utf-8") as handle:
        handle.write("Plot No,Village,Farmer Name,predicted_ccs_pct\n")
        handle.write("2,SAINATHNAGAR,A,9.0\n")
        handle.write("10,SAINATHNAGAR,B,9.0\n")
        handle.write("9,OTHER,C,11.0\n")
        handle.write("99,NOWHERE,D,12.0\n")
        handle.write("bad,NOWHERE,E,not-a-number\n")
    return boundary, ccs


class JohnDeereTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = os.path.join(self.tmp.name, "tokens.sqlite")
        self._saved = {}
        for key in ("JD_TOKEN_STORE", "JD_CLIENT_ID", "JD_CLIENT_SECRET", "JD_REDIRECT_URI", "JD_API_BASE", "JD_SCOPES", "JD_PUSH_TOKEN"):
            self._saved[key] = os.environ.get(key)
        os.environ["JD_TOKEN_STORE"] = self.store
        os.environ["JD_CLIENT_ID"] = "cid-test"
        os.environ["JD_CLIENT_SECRET"] = "super-secret-value"
        os.environ["JD_REDIRECT_URI"] = "https://ikshuvruddhi.onrender.com/api/oem/jd/callback"
        os.environ["JD_API_BASE"] = "https://sandboxapi.deere.com/platform"
        os.environ["JD_SCOPES"] = "ag3 offline_access"
        os.environ["JD_PUSH_TOKEN"] = "push-token"

    def tearDown(self):
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.tmp.cleanup()

    def test_authorize_url_has_state_and_no_secret(self):
        url = build_authorize_redirect()
        self.assertNotIn("super-secret-value", url)
        parsed = urllib.parse.urlparse(url)
        self.assertEqual(parsed.scheme, "https")
        self.assertEqual(parsed.netloc, "signin.johndeere.com")
        query = urllib.parse.parse_qs(parsed.query)
        self.assertEqual(query["response_type"], ["code"])
        self.assertEqual(query["client_id"], ["cid-test"])
        self.assertEqual(query["redirect_uri"], ["https://ikshuvruddhi.onrender.com/api/oem/jd/callback"])
        self.assertEqual(query["scope"], ["ag3 offline_access"])
        self.assertTrue(query["state"][0])
        self.assertTrue(consume_state(query["state"][0]))
        self.assertFalse(consume_state(query["state"][0]))

    def test_bad_state_does_not_exchange(self):
        build_authorize_redirect()

        def handler(method, url, headers, data):
            raise AssertionError("token endpoint was called")

        with self.assertRaises(OAuthError):
            finish_oauth_callback("auth-code", "not-the-state", _Session(handler))

    def test_exchange_and_refresh_hide_tokens(self):
        url = build_authorize_redirect()
        state = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)["state"][0]
        seen = []

        def handler(method, url, headers, data):
            seen.append((method, url, data, headers))
            if "oauth2" in url and method == "POST":
                form = urllib.parse.parse_qs(data)
                if form["grant_type"][0] == "authorization_code":
                    self.assertEqual(form["code"], ["auth-code"])
                    self.assertEqual(form["client_secret"], ["super-secret-value"])
                    self.assertNotIn("Authorization", headers)
                    return _Response(
                        200,
                        {
                            "access_token": "ACCESS-SECRET",
                            "refresh_token": "REFRESH-SECRET",
                            "expires_in": 43200,
                            "token_type": "Bearer",
                            "scope": "ag3 offline_access",
                        },
                    )
            if url.endswith("/organizations?itemLimit=100"):
                return _Response(
                    200,
                    {
                        "values": [
                            {
                                "id": "org-1",
                                "name": "Test Org",
                                "links": [
                                    {
                                        "rel": "connections",
                                        "uri": "https://connections.deere.com/connections/cid-test/select-organizations",
                                    }
                                ],
                            }
                        ]
                    },
                )
            raise AssertionError(url)

        public = finish_oauth_callback("auth-code", state, _Session(handler))
        encoded = json.dumps(public)
        self.assertNotIn("ACCESS-SECRET", encoded)
        self.assertNotIn("REFRESH-SECRET", encoded)
        self.assertNotIn("super-secret-value", encoded)
        self.assertTrue(public["connected"])
        self.assertTrue(public["connections_redirect"].startswith("https://connections.deere.com/"))
        redirect = urllib.parse.parse_qs(urllib.parse.urlparse(public["connections_redirect"]).query)
        self.assertEqual(redirect["redirect_uri"], ["https://ikshuvruddhi.onrender.com/api/oem/jd/connected"])
        self.assertEqual(read_token()["access_token"], "ACCESS-SECRET")

        with self.assertRaises(OAuthError):
            finish_oauth_callback("auth-code", state, _Session(handler))

        def refresh_handler(method, url, headers, data):
            form = urllib.parse.parse_qs(data)
            self.assertEqual(form["grant_type"], ["refresh_token"])
            self.assertEqual(form["refresh_token"], ["REFRESH-SECRET"])
            self.assertNotIn("Authorization", headers)
            return _Response(200, {"access_token": "ACCESS-NEW", "expires_in": 40000, "token_type": "Bearer"})

        refreshed = refresh_tokens(_Session(refresh_handler))
        self.assertNotIn("ACCESS-NEW", json.dumps(refreshed))
        self.assertEqual(read_token()["access_token"], "ACCESS-NEW")
        self.assertEqual(read_token()["refresh_token"], "REFRESH-SECRET")

    def test_token_error_is_redacted(self):
        def handler(method, url, headers, data):
            return _Response(400, text='{"error":"invalid_grant","access_token":"SECRETTOKENVALUE"}')

        with self.assertRaises(DeereApiError) as caught:
            exchange_code("auth-code", _Session(handler))
        self.assertNotIn("SECRETTOKENVALUE", str(caught.exception))
        self.assertIn("<redacted>", str(caught.exception))
        self.assertIsNone(read_token())

    def test_catalog_ranks_real_fixture_rules(self):
        boundary, ccs = _tiny_files(self.tmp.name)
        catalog = load_catalog(boundary, ccs)
        self.assertEqual([plot["plot_no"] for plot in catalog["plots"]], ["9", "2", "10"])
        self.assertEqual([plot["harvest_rank"] for plot in catalog["plots"]], [1, 2, 3])
        self.assertEqual(catalog["joined"], 3)
        self.assertEqual(catalog["boundary_without_predicted_ccs"], 1)
        self.assertEqual(catalog["predicted_ccs_without_boundary"], 1)
        self.assertEqual(catalog["ccs_unparsed"], 1)
        self.assertEqual(catalog["plots"][0]["predicted_ccs_pct"], 11.0)
        self.assertGreater(catalog["plots"][0]["predicted_ccs_pct"], catalog["plots"][1]["predicted_ccs_pct"])

    def test_gangamai_files_join_plot_19(self):
        catalog = load_catalog()
        self.assertEqual(catalog["boundary_features"], 28847)
        self.assertEqual(catalog["ccs_rows"], 26471)
        self.assertEqual(catalog["joined"], 25378)
        self.assertEqual(catalog["boundary_without_predicted_ccs"], 3469)
        self.assertEqual(catalog["predicted_ccs_without_boundary"], 1093)
        self.assertEqual(catalog["ccs_unparsed"], 0)
        self.assertEqual(catalog["plots"][0]["harvest_rank"], 1)
        self.assertGreaterEqual(catalog["plots"][0]["predicted_ccs_pct"], catalog["plots"][1]["predicted_ccs_pct"])
        ranks = [plot["harvest_rank"] for plot in catalog["plots"]]
        self.assertEqual(ranks, list(range(1, len(ranks) + 1)))
        plot = next(item for item in catalog["plots"] if item["plot_no"] == "19")
        self.assertAlmostEqual(plot["predicted_ccs_pct"], 10.77, places=2)
        self.assertEqual(plot["ring"][0], (75.1374494, 19.4668995))
        self.assertEqual(plot["ring"][0], plot["ring"][-1])
        self.assertEqual(plot["village"], "SUKALI BU.")
        calls = build_plot_calls(plot, "test-org", now=__import__("datetime").datetime(2026, 12, 2, tzinfo=__import__("datetime").timezone.utc))
        field = calls[0]["json"]
        self.assertEqual(field["name"], "Gangamai 19")
        self.assertEqual(field["farms"]["farms"][0]["name"], "SUKALI BU.")
        self.assertFalse(field["archived"])
        boundary = calls[1]["json"]
        self.assertEqual(boundary["sourceType"], "External")
        self.assertEqual(boundary["multipolygons"][0]["rings"][0]["points"][0], {"@type": "Point", "lat": 19.4668995, "lon": 75.1374494})
        self.assertEqual(calls[0]["headers"]["Content-Type"], AXIOM)
        self.assertEqual(calls[0]["headers"]["Accept"], AXIOM)
        self.assertEqual(calls[5]["headers"]["Content-Type"], "application/zip")
        self.assertNotIn("super-secret-value", json.dumps(calls))
        self.assertIn("mapLayerSummaries", calls[2]["url"])
        self.assertIn("/mapLayers", calls[3]["url"])
        self.assertIn("/fileResources", calls[4]["url"])
        self.assertTrue(calls[5]["url"].endswith("/fileResources/{fileResourceId}"))

    def test_shapefile_carries_ring_and_zone_color(self):
        plot = {
            "plot_no": "19",
            "predicted_ccs_pct": 10.77,
            "harvest_rank": 1,
            "harvest_band": priority_band(1, 10),
            "ring": [(75.1374494, 19.4668995), (75.1366106, 19.4667615), (75.1366106, 19.4659284), (75.1374221, 19.4658805), (75.1374494, 19.4668995)],
        }
        blob = harvest_priority_shapefile(plot)
        self.assertEqual(blob[:2], b"PK")
        archive = zipfile.ZipFile(io.BytesIO(blob))
        shp = archive.read("gangamai_harvest_priority.shp")
        self.assertEqual(struct.unpack(">i", shp[:4])[0], 9994)
        self.assertEqual(struct.unpack_from("<i", shp, 108)[0], 5)
        lon, lat = struct.unpack_from("<2d", shp, 156)
        self.assertAlmostEqual(lon, 75.1374494)
        self.assertAlmostEqual(lat, 19.4668995)
        dbf = archive.read("gangamai_harvest_priority.dbf")
        self.assertIn(b"(27, 158, 119)", dbf)
        self.assertIn(b"19", dbf)

    def test_axiom_content_type_survives_requests_preparation(self):
        prepared = requests.Request(
            "POST",
            "https://sandboxapi.deere.com/platform/organizations/1/fields",
            headers={"Accept": AXIOM, "Content-Type": AXIOM, "Authorization": "Bearer stored-token"},
            data=b"{}",
        ).prepare()
        self.assertEqual(prepared.headers["Content-Type"], AXIOM)
        self.assertNotEqual(prepared.headers["Content-Type"], "application/json")

    def test_dry_run_makes_no_http_call(self):
        boundary, ccs = _tiny_files(self.tmp.name)
        catalog = load_catalog(boundary, ccs)

        def handler(method, url, headers, data):
            raise AssertionError("dry-run called the network")

        result = push_gangamai(org_id="test-org", execute=False, limit=2, sample=1, session=_Session(handler), catalog=catalog)
        self.assertTrue(result["dry_run"])
        self.assertFalse(result["execute"])
        self.assertEqual(result["plot_count_selected"], 2)
        self.assertEqual(result["deletes"], 0)
        self.assertEqual(result["sample_payloads"][0][0]["json"]["name"], "Gangamai 9")
        self.assertNotIn("super-secret-value", json.dumps(result))

    def test_execute_requires_org_and_refuses_bad_ids(self):
        with self.assertRaises(PushRefused):
            push_gangamai(execute=True)
        with self.assertRaises(PushRefused):
            push_gangamai(execute=True, org_id="../etc")
        with self.assertRaises(PushRefused):
            push_gangamai(execute=False, org_id="ok", limit=0, catalog={"plots": []})
        self.assertEqual(main(["--execute"]), 2)

    def test_execute_is_idempotent_and_never_deletes(self):
        boundary, ccs = _tiny_files(self.tmp.name)
        catalog = load_catalog(boundary, ccs)
        # Only the top plot, village OTHER, so the farm is created by name.
        catalog = dict(catalog)
        catalog["plots"] = [plot for plot in catalog["plots"] if plot["plot_no"] == "9"]
        _save_token("ACCESS-SECRET", "REFRESH-SECRET", 40000, "Bearer", "ag3 offline_access")
        state = {"fields": {}, "boundaries": set(), "summaries": set()}

        def handler(method, url, headers, data):
            self.assertTrue(headers.get("Authorization", "").startswith("Bearer "))
            self.assertNotIn("super-secret-value", headers.get("Authorization", ""))
            parsed = urllib.parse.urlparse(url)
            self.assertNotEqual(parsed.hostname, "evil.example")
            path = parsed.path
            if path.endswith("/farms"):
                return _Response(200, {"values": [], "links": [{"rel": "nextPage", "uri": "https://evil.example/steal"}]})
            if method == "GET" and path.endswith("/fields"):
                values = [{"name": name, "id": fid} for name, fid in state["fields"].items()]
                return _Response(200, {"values": values, "links": [{"rel": "nextPage", "uri": "https://evil.example/steal"}]})
            if method == "POST" and path.endswith("/fields"):
                body = json.loads(data.decode("utf-8"))
                self.assertEqual(headers["Content-Type"], AXIOM)
                self.assertEqual(body["farms"]["farms"][0]["name"], "OTHER")
                fid = "field-9"
                state["fields"][body["name"]] = fid
                return _Response(201, text="", headers={"Location": "https://sandboxapi.deere.com/platform/organizations/test-org/fields/" + fid})
            if method == "GET" and path.endswith("/boundaries"):
                values = [{"name": "Gangamai 9 boundary", "id": "b1"}] if "field-9" in state["boundaries"] else []
                return _Response(200, {"values": values})
            if method == "POST" and path.endswith("/boundaries"):
                body = json.loads(data.decode("utf-8"))
                self.assertEqual(body["sourceType"], "External")
                self.assertEqual(body["multipolygons"][0]["rings"][0]["points"][0]["lat"], 18.1)
                state["boundaries"].add("field-9")
                return _Response(201, text="", headers={"Location": "https://sandboxapi.deere.com/platform/organizations/test-org/fields/field-9/boundaries/b1"})
            if method == "GET" and "mapLayerSummaries" in path:
                values = [{"title": "Gangamai harvest priority", "id": "sum-1"}] if state["summaries"] else []
                return _Response(200, {"values": values})
            if method == "POST" and path.endswith("/mapLayerSummaries"):
                body = json.loads(data.decode("utf-8"))
                self.assertEqual(body["title"], "Gangamai harvest priority")
                self.assertEqual(body["mapType"], "OTHER")
                return _Response(201, text="", headers={"Location": "https://sandboxapi.deere.com/platform/mapLayerSummaries/sum-1"})
            if method == "POST" and path.endswith("/mapLayers"):
                return _Response(201, text="", headers={"Location": "https://sandboxapi.deere.com/platform/mapLayers/layer-1"})
            if method == "POST" and path.endswith("/fileResources"):
                body = json.loads(data.decode("utf-8"))
                self.assertEqual(body["mimeType"], "application/zip")
                return _Response(201, text="", headers={"Location": "https://sandboxapi.deere.com/platform/fileResources/file-1"})
            if method == "PUT" and "/fileResources/" in path:
                self.assertEqual(headers["Content-Type"], "application/zip")
                self.assertTrue(data.startswith(b"PK"))
                state["summaries"].add("sum-1")
                return _Response(204, text="")
            raise AssertionError(method + " " + url)

        session = _Session(handler)
        first = push_gangamai(org_id="test-org", execute=True, session=session, catalog=catalog, sample=0)
        self.assertEqual(first["write_summary"]["fields_created"], 1)
        self.assertEqual(first["write_summary"]["boundaries_created"], 1)
        self.assertEqual(first["write_summary"]["map_layers_created"], 1)
        self.assertEqual(first["write_summary"]["errors"], 0)
        self.assertNotIn("ACCESS-SECRET", json.dumps(first))
        self.assertFalse(any(call["method"] == "DELETE" for call in session.calls))
        self.assertFalse(any("evil.example" in call["url"] for call in session.calls))

        second = push_gangamai(org_id="test-org", execute=True, session=session, catalog=catalog, sample=0)
        self.assertEqual(second["write_summary"]["fields_reused"], 1)
        self.assertEqual(second["write_summary"]["boundaries_reused"], 1)
        self.assertEqual(second["write_summary"]["map_layers_reused"], 1)
        self.assertEqual(second["write_summary"]["fields_created"], 0)
        posts = [call for call in session.calls if call["method"] == "POST"]
        # First push posts field, boundary, summary, layer, file resource. Second posts nothing.
        self.assertEqual(len(posts), 5)

    def test_existing_farm_id_is_reused(self):
        boundary, ccs = _tiny_files(self.tmp.name)
        catalog = load_catalog(boundary, ccs)
        catalog = dict(catalog)
        catalog["plots"] = [plot for plot in catalog["plots"] if plot["plot_no"] == "2"]
        _save_token("ACCESS-SECRET", "REFRESH-SECRET", 40000, "Bearer", "ag3")
        posted = {}

        def handler(method, url, headers, data):
            path = urllib.parse.urlparse(url).path
            if path.endswith("/farms"):
                return _Response(200, {"values": [{"name": "SAINATHNAGAR", "id": "farm-77"}]})
            if method == "GET" and path.endswith("/fields"):
                return _Response(200, {"values": []})
            if method == "POST" and path.endswith("/fields"):
                posted["field"] = json.loads(data.decode("utf-8"))
                return _Response(201, text="", headers={"Location": "https://sandboxapi.deere.com/platform/organizations/test-org/fields/field-2"})
            if method == "GET" and path.endswith("/boundaries"):
                return _Response(200, {"values": [{"name": "already", "id": "keep"}]})
            if "mapLayerSummaries" in path and method == "GET":
                return _Response(200, {"values": [{"title": "Gangamai harvest priority", "id": "sum"}]})
            raise AssertionError(method + " " + path)

        result = push_gangamai(org_id="test-org", execute=True, session=_Session(handler), catalog=catalog, sample=0)
        self.assertEqual(posted["field"]["farms"]["farms"][0]["id"], "farm-77")
        self.assertEqual(result["write_summary"]["boundaries_left_existing"], 1)
        self.assertEqual(result["write_summary"]["boundaries_created"], 0)
        self.assertEqual(result["write_summary"]["map_layers_reused"], 1)

    def test_off_host_link_is_not_called_with_the_token(self):
        _save_token("ACCESS-SECRET", "REFRESH-SECRET", 40000, "Bearer", "ag3")

        def handler(method, url, headers, data):
            if "evil.example" in url:
                raise AssertionError("token left the API host")
            return _Response(200, {"values": [], "links": [{"rel": "nextPage", "uri": "https://evil.example/next"}]})

        client = DeereClient(_Session(handler))
        self.assertEqual(list(client.iter_values("https://sandboxapi.deere.com/platform/organizations/1/fields?itemLimit=100")), [])
        with self.assertRaises(DeereApiError):
            client.request("GET", "https://evil.example/organizations")

    def test_push_token_and_routes_are_wired(self):
        self.assertTrue(push_token_matches("push-token"))
        self.assertFalse(push_token_matches("nope"))
        self.assertFalse(push_token_matches(""))
        source = open(os.path.join(os.path.dirname(os.path.dirname(__file__)), "backend_main.py"), encoding="utf-8").read()
        for path in ("/api/oem/jd/connect", "/api/oem/jd/callback", "/api/oem/jd/connected", "/api/oem/jd/status", "/api/oem/jd/connections", "/api/oem/jd/push"):
            self.assertIn(path, source)
        module = open(os.path.join(os.path.dirname(os.path.dirname(__file__)), "ml", "john_deere_oc.py"), encoding="utf-8").read()
        self.assertNotIn('request("DELETE"', module)
        self.assertFalse(hasattr(DeereClient, "delete"))

    def test_expired_access_token_is_refreshed_before_the_platform_call(self):
        _save_token("OLD-ACCESS", "REFRESH-SECRET", 40000, "Bearer", "ag3")
        import sqlite3

        with sqlite3.connect(self.store) as conn:
            conn.execute("UPDATE oauth_token SET expires_at = ?", (time.time() - 5,))
        seen = []

        def handler(method, url, headers, data):
            seen.append(url)
            if "oauth2" in url:
                form = urllib.parse.parse_qs(data)
                self.assertEqual(form["grant_type"], ["refresh_token"])
                return _Response(200, {"access_token": "NEW-ACCESS", "expires_in": 40000, "token_type": "Bearer"})
            self.assertEqual(headers.get("Authorization"), "Bearer NEW-ACCESS")
            return _Response(200, {"values": []})

        client = DeereClient(_Session(handler))
        self.assertEqual(list(client.iter_values("https://sandboxapi.deere.com/platform/organizations?itemLimit=100")), [])
        self.assertIn("oauth2", seen[0])


if __name__ == "__main__":
    unittest.main()
