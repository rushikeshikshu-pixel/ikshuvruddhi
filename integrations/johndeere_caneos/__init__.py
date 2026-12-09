# -*- coding: utf-8 -*-
"""
integrations/johndeere_caneos
=============================
John Deere Operations Center Sandbox & Production API connector for CaneOS
(Ticket 4703312 — ikshuintelligence.com).
"""

# Runs before anything imports ml.chidflow_bridge: the VAEP signer reads CHIDFLOW_VAEP_SIGNING_SECRET at import time, and
# shells/services often do not inherit Windows *User* env vars. Only fills variables that are missing; never prints them.
from integrations.windows_user_env import load_user_env

load_user_env()

from integrations.johndeere_caneos.client import DeereOperationsClient  # noqa: E402
from integrations.johndeere_caneos.config import DeereConfig, get_deere_config  # noqa: E402
from integrations.johndeere_caneos.exporter import (  # noqa: E402
    build_caneos_field_payloads,
    get_deere_sync_telemetry,
    run_ticket_4703312_sync,
)

__all__ = [
    "DeereConfig",
    "DeereOperationsClient",
    "build_caneos_field_payloads",
    "get_deere_config",
    "get_deere_sync_telemetry",
    "run_ticket_4703312_sync",
]
