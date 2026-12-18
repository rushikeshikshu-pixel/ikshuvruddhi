# -*- coding: utf-8 -*-
"""
Phase-2 runner: loads tokens saved by oauth_callback_server.py into the CredentialVault and
runs the Ticket 4703312 export LIVE against the Deere SANDBOX. Never prints tokens.
Usage:  python -m integrations.johndeere_caneos.run_live_export [--org-id <deere org id>] [--plots 3]
        [--env sandbox|production] [--allow-production-writes]
Sandbox is the default. Production runs only with --env production (or DEERE_ENVIRONMENT=production) and, because
this is a LIVE write, --allow-production-writes plus an explicit --org-id.
Without --org-id it lists organizations from the sandbox and uses the first one.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from integrations.johndeere_caneos.client import DeereOperationsClient  # noqa: E402
from integrations.johndeere_caneos import token_store  # noqa: E402
from integrations.johndeere_caneos.config import get_deere_config  # noqa: E402
from integrations.johndeere_caneos.exporter import run_ticket_4703312_sync  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--org-id", default="")
    ap.add_argument("--plots", type=int, default=3)
    ap.add_argument("--no-skip-existing", action="store_true", help="Do not reuse fields that already exist by name")
    ap.add_argument("--env", choices=["sandbox", "production"], default="", help="Default: sandbox")
    ap.add_argument("--allow-production-writes", action="store_true")
    args = ap.parse_args()
    if args.env:
        os.environ["DEERE_ENVIRONMENT"] = args.env
    if args.allow_production_writes:
        os.environ["DEERE_ALLOW_PRODUCTION_WRITES"] = "1"
    from integrations.johndeere_caneos.config import expected_api_host, production_writes_allowed

    cfg = get_deere_config()
    if expected_api_host(cfg.environment) not in cfg.api_base_url:
        sys.exit(f"Refusing: API base URL does not match the Deere {cfg.environment} environment.")
    if cfg.environment == "production":
        if not production_writes_allowed():
            sys.exit("Refusing: PRODUCTION live export needs --allow-production-writes.")
        if not args.org_id:
            sys.exit("Refusing: PRODUCTION live export needs an explicit --org-id.")
    meta = token_store.load_tokens_into_vault()  # DPAPI file -> ChidFlow CredentialVault; no raw token handled here
    print(f"Tokens loaded into ChidFlow vault: {meta}")
    org_id = args.org_id
    if not org_id:
        orgs = DeereOperationsClient(config=cfg).list_organizations()
        if not orgs:
            sys.exit("No organizations returned by the sandbox.")
        org_id = str(orgs[0].get("id"))
        print(f"Using {cfg.environment} org id={org_id} name={orgs[0].get('name')}")
    res = run_ticket_4703312_sync(org_id=org_id, max_plots=args.plots, live=True, skip_existing=not args.no_skip_existing)
    print(json.dumps({k: v for k, v in res.items() if k != "payloads_preview"}, indent=2))


if __name__ == "__main__":
    main()
