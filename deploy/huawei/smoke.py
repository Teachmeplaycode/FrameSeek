"""Exercise a running service or start an isolated public service with a synthetic video."""
import argparse
from pathlib import Path
import time

import httpx


def check_video(client, video):
    with video.open("rb") as source:
        response = client.post("/api/videos", files={"file": (video.name, source, "video/mp4")},
                               data={"task": "合成素材部署验证"})
    job_id = response.raise_for_status().json()["job_id"]
    path = f"/api/link-jobs/{job_id}"
    for _ in range(120):
        state = client.get(path).raise_for_status().json()
        if not state["running"] and all(state[k]["status"] not in ("pending", "running")
                                        for k in ("transcript", "screentext")):
            break
        time.sleep(2)
    else:
        raise RuntimeError("video processing did not finish")
    coverage = state["coverage"]
    assert coverage["ok"] > 0, "no frames decoded"
    first = next(slot for slot in state["slots"] if slot["status"] == "ok")
    frame_path = f"{path}/frames/{first['index']}.jpg"
    frame = client.get(frame_path).raise_for_status()
    assert frame.content.startswith(b"\xff\xd8") and frame.content.endswith(b"\xff\xd9")
    captions = client.get(path + "/screentext").raise_for_status().json()
    assert captions["status"] == state["screentext"]["status"] == "disabled" and not captions["segments"]
    with client.stream("GET", path + "/events") as events:
        assert events.status_code == 200 and "text/event-stream" in events.headers["content-type"]
        assert any(line.startswith("data:") for line in events.iter_lines()), "no SSE events"
    sessions = client.get("/api/sessions").raise_for_status().json()["sessions"]
    assert any(row["id"] == job_id for row in sessions)
    print(f"PASS upload, frames={coverage['ok']}/{coverage['total']}, JPEG, SSE and saved session. "
          f"ASR={state['transcript']['status']}, OCR=disabled", flush=True)
    return state, frame_path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("video", type=Path, nargs="?")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--notes", action="store_true", help="Run isolated two-account note checks without a video")
    modes.add_argument("--public", action="store_true", help="Exercise a temporary loopback public instance")
    parser.add_argument("--base", help="Existing service for the legacy video check (default http://127.0.0.1:17080)")
    args = parser.parse_args()
    if not __debug__:
        parser.error("run with Python assertions enabled")
    if args.notes:
        if args.video:
            parser.error("--notes runs separately from video processing")
        from notes_smoke import verify
        return verify()
    if args.public and args.base is not None:
        parser.error("--public does not accept --base")
    if not args.video:
        parser.error("supply a video or use --notes")
    if args.public:
        from public_smoke import verify
        return verify(args.video, check_video)
    # Production image CI pipes this file alone to Python; keep this path self-contained.
    with httpx.Client(base_url=args.base or "http://127.0.0.1:17080", timeout=30) as client:
        assert client.get("/api/health").raise_for_status().json()["ok"]
        assert client.get("/").status_code == 200
        assert client.get("/api/unknown-smoke-route").status_code == 404
        check_video(client, args.video)


if __name__ == "__main__":
    main()
