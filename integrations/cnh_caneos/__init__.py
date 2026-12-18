"""CNH FieldOps (CaneOS, App ID 4935) staging integration."""

# Load Windows User env vars before ml.chidflow_bridge creates the VAEP signer (same as johndeere_caneos).
try:
    from integrations.windows_user_env import load_user_env

    load_user_env()
except Exception:  # pragma: no cover
    pass
