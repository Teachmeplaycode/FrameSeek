"""Run inside the KC2 application image after mounting the deployment secrets.

This writes one synthetic object per invocation, never scans user files,
and requires an OBS response rather than accepting EVS recovery.
"""
import base64
import secrets

from modules.storage import rds
from modules.storage.base import StorageError
from modules.storage.router import _dispatch


def main():
    import tempfile
    from pathlib import Path

    if not rds.enabled() or rds.probe():
        raise SystemExit("PostgreSQL catalogue unavailable")
    owner, stranger = secrets.token_hex(16), secrets.token_hex(16)
    body = b"# FrameSeek synthetic backup\n" + secrets.token_hex(8).encode()
    with tempfile.TemporaryDirectory() as tmp:
        def call(action, account=owner, **kwargs):
            return _dispatch(Path(tmp), account, action, kwargs)

        if call("status")["mode"] != "obs":
            raise SystemExit("OBS not configured")
        item = call("upload", name="synthetic.md", mode="obs",
                    base64=base64.b64encode(body).decode())["item"]
        try:
            if item["mode"] != "obs" or call("list")["items"] != [item]:
                raise SystemExit("Cloud upload or catalogue read failed")
            print("PostgreSQL catalogue + OBS PUT passed")
            result = call("download", id=item["id"], mode="obs")
            if result.headers["X-Storage-Mode"] != "obs" or result.body != body:
                raise SystemExit("Verified OBS GET required")
            print("OBS GET and byte comparison passed")
            try:
                call("download", stranger, id=item["id"], mode="obs")
            except StorageError as exc:
                if exc.status != 404:
                    raise
            else:
                raise SystemExit("Cross-account access unexpectedly allowed")
            print("Account isolation passed")
        finally:
            call("remove", id=item["id"])
        if call("list")["items"]:
            raise SystemExit("Cleanup failed")
        print("Snapshot cleanup passed")


if __name__ == "__main__":
    main()
