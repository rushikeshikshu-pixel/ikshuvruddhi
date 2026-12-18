# -*- coding: utf-8 -*-
"""
integrations/windows_user_env.py
================================
Loads selected Windows *User* environment variables (HKCU\\Environment) into the current process when they are not
already set. Processes started from some shells/services do not inherit User variables, which silently left
CHIDFLOW_VAEP_SIGNING_SECRET unset and made receipts use an ephemeral key.

This module deliberately lives outside `integrations.johndeere_caneos` so it can be imported (and run) BEFORE
`ml.chidflow_bridge` creates the VAEP signer at import time. It never prints or logs values.
"""
from __future__ import annotations

import os
import sys
from typing import Dict, Iterable, List

DEFAULT_NAMES = (
    "DEERE_CLIENT_ID",
    "DEERE_CLIENT_SECRET",
    "DEERE_REDIRECT_URI",
    "DEERE_ENVIRONMENT",
    "DEERE_SCOPES",
    "CHIDFLOW_VAEP_SIGNING_SECRET",
    "CHIDFLOW_AUTH_SECRET",
)


def load_user_env(names: Iterable[str] = DEFAULT_NAMES) -> Dict[str, bool]:
    """Sets any missing variable from the Windows User scope. Returns {name: present_after} (no values)."""
    present: Dict[str, bool] = {}
    reg = None
    if sys.platform == "win32":
        try:
            import winreg

            reg = winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment")
        except OSError:
            reg = None
    try:
        for name in names:
            if not os.environ.get(name) and reg is not None:
                try:
                    value, _kind = winreg.QueryValueEx(reg, name)
                except OSError:
                    value = ""
                if value:
                    os.environ[name] = str(value)
            present[name] = bool(os.environ.get(name))
    finally:
        if reg is not None:
            reg.Close()
    return present


def missing(names: Iterable[str] = DEFAULT_NAMES, required: Iterable[str] = ("CHIDFLOW_VAEP_SIGNING_SECRET",)) -> List[str]:
    return [n for n in required if not os.environ.get(n)]
