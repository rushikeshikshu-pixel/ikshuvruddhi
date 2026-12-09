# CaneOS John Deere Operations Center connector (ticket 4703312) - SANDBOX ONLY

ChidFlow-guarded client for the John Deere Operations Center API, exercised against the Deere **sandbox**
(`sandboxapi.deere.com`). The runners refuse to run against any other environment.

| File | Purpose |
|---|---|
| `client.py` | Guarded Deere client: every call goes through `ChidFlowExecutionGuard` (policy check, just-in-time `$CREDENTIAL{}` injection, signed receipt) and is logged to `outputs/deere_sandbox_ticket_4703312/api_audit_log.jsonl`. Includes field/boundary/map layer/file resource calls and an automatic refresh-token flow (on 401 or near expiry). |
| `token_store.py` | Windows DPAPI-encrypted token file (`%LOCALAPPDATA%\caneos_deere\tokens.dpapi`), loaded into the ChidFlow vault. |
| `oauth_callback_server.py` | One-time sign-in listener on `http://localhost:9090/callback`. |
| `exporter.py`, `run_live_export.py` | Creates fields + boundaries + map layer summaries for Gangamai plots (`--live` = sandbox). |
| `map_layers.py`, `run_map_layers.py` | Renders per-plot PNG map layers and attaches them to the summaries (resumable: `plan`, `apply`, `verify`). |
| `routes.py` | `APIRouter` (`/api/deere/*`) plus `create_app()` for stand-alone use. |

Setup: set `DEERE_CLIENT_ID`, `DEERE_CLIENT_SECRET`, `DEERE_REDIRECT_URI` and `CHIDFLOW_VAEP_SIGNING_SECRET` (fixed receipt key) as environment variables;
the package also fills any that are missing from the Windows User scope when it is imported (`integrations/windows_user_env.py`), before the ChidFlow signer is created. Never commit secrets or tokens.
See `requirements-deere.txt` for extra dependencies, including the ChidFlow build requirement.
