"""Provider-agnostic storage and catalog resolution driven by config.

Web deployments (`PUBLIC_DEMO=1`) are configured by the site operator via env/config:
  - `STORAGE_PROVIDER` / `FRAMESEEK_STORAGE_PROVIDER`: `auto` (default) | `huawei_obs` | `local`
    - Currently defaults to Huawei Cloud OBS when `OBS_ENABLED=1`, and can be switched to
      `local` or another future cloud adapter without changing business routes.
  - `FRAMESEEK_CATALOG`: `sqlite` (default) | `postgres` (opt-in PostgreSQL/RDS catalog)
    - `FRAMESEEK_PG_SERVICE`: libpq service name (default `frameseek`)
    - `FRAMESEEK_PG_DSN`: optional explicit DSN override for non-service-file Postgres hosts

Local/desktop deployments (`PUBLIC_DEMO` off) are user-managed (`managed_by="user"`):
  - Users control their own local storage and optional personal cloud backup in Settings.
"""
from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
from typing import Any, Callable, Mapping

from .local import LocalStorage
from .obs import HuaweiOBSStorage
from . import rds


@dataclass(frozen=True)
class ProviderSpec:
    id: str
    label: str
    configure: Callable[[Mapping[str, str]], tuple[Any | None, str]]


# Registry of cloud object storage providers. Adding Tencent COS / S3 / MinIO only
# requires registering a new ProviderSpec here and setting STORAGE_PROVIDER=<id>.
CLOUD_PROVIDERS: dict[str, ProviderSpec] = {
    "huawei_obs": ProviderSpec("huawei_obs", "华为云 OBS", HuaweiOBSStorage.configure),
}

_PROVIDER_ALIASES: dict[str, str] = {
    "": "auto",
    "auto": "auto",
    "obs": "huawei_obs",
    "huawei": "huawei_obs",
    "huawei_obs": "huawei_obs",
    "local": "local",
    "none": "local",
    "off": "local",
    "disabled": "local",
}


@dataclass(frozen=True)
class ResolvedStorage:
    cloud: Any | None
    mode: str            # "obs" (active cloud) | "local"
    reason: str          # "ready" | "disabled" | "incomplete" | "invalid" | "unsupported"
    provider: str        # "huawei_obs" | "local" | future provider id
    provider_label: str  # UI display label
    catalog: str         # "postgres" | "sqlite"
    managed_by: str      # "site" (web) | "user" (local/desktop)

    def metadata(self) -> dict[str, str]:
        return {
            "mode": self.mode,
            "reason": self.reason,
            "provider": self.provider,
            "provider_label": self.provider_label,
            "catalog": self.catalog,
            "managed_by": self.managed_by,
        }


def configured_provider(env: Mapping[str, str]) -> str:
    raw = (
        env.get("STORAGE_PROVIDER")
        or env.get("FRAMESEEK_STORAGE_PROVIDER")
        or os.environ.get("STORAGE_PROVIDER")
        or os.environ.get("FRAMESEEK_STORAGE_PROVIDER")
        or "auto"
    ).strip().lower()
    return _PROVIDER_ALIASES.get(raw, raw)


def resolve_storage(env: Mapping[str, str], *, public_mode: bool) -> ResolvedStorage:
    managed_by = "site" if public_mode else "user"
    fallback_label = "站点存储" if public_mode else "本机存储"
    catalog = "postgres" if rds.enabled() else "sqlite"
    selected = configured_provider(env)

    if selected == "local":
        return ResolvedStorage(None, "local", "disabled", "local", fallback_label, catalog, managed_by)

    provider_id = "huawei_obs" if selected == "auto" else selected
    spec = CLOUD_PROVIDERS.get(provider_id)
    if spec is None:
        return ResolvedStorage(None, "local", "unsupported", "local", fallback_label, catalog, managed_by)

    cloud, reason = spec.configure(env)
    if cloud is not None:
        return ResolvedStorage(cloud, "obs", reason, spec.id, spec.label, catalog, managed_by)
    return ResolvedStorage(None, "local", reason, "local", fallback_label, catalog, managed_by)


def resolve_catalog_store(directory: Path):
    return rds.RdsStorage(directory) if rds.enabled() else LocalStorage(directory)
