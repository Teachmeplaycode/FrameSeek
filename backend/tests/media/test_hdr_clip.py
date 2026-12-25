"""HDR (HLG / PQ) video in frames, MP4 cuts and GIFs: brought to SDR brightness; SDR left exactly as it was.

The clips are made here with ffmpeg and their pixels read back. The ones that convert need an ffmpeg
with zscale (Debian's has it, Homebrew's `ffmpeg` doesn't) and are skipped without it.
"""
import asyncio
import functools
import http.server
import logging
import shutil
import subprocess
import threading
import types

import cv2
import numpy as np
import pytest

from modules.frames import FrameJob, grabber
from modules.media import clip, hdr
from modules.video_source import ResolvedVideo, Stream
from modules.video_source.local import PLATFORM as LOCAL

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
needs_zscale = pytest.mark.skipif(shutil.which("ffmpeg") is None or not hdr.can_tone_map(), reason="needs ffmpeg with zscale")
# The luma each curve gives HDR reference white (203 nits): 75% of an HLG signal, 58% of a PQ one.
WHITE = {hdr.HLG: 180, hdr.PQ: 143, "bt709": 235}
W, H = 160, 120
ADDRESS = "https://cdn.example/v.mp4?sign=1"


@pytest.fixture(autouse=True)
def forget(monkeypatch):
    hdr._cache.clear()
    monkeypatch.setattr(hdr, "_filters", hdr._filters)  # a test that changes it doesn't keep it


def make(path, transfer, sound=False):
    """Two seconds, black on the left and reference white on the right, labelled with `transfer`."""
    luma = np.full((H, W), 16, np.uint8)
    luma[:, W // 2:] = WHITE[transfer]
    raw = (luma.tobytes() + bytes([128]) * (W * H // 2)) * 20
    gamut, matrix = ("bt709", "bt709") if transfer == "bt709" else ("bt2020", "bt2020nc")
    audio = ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-c:a", "aac", "-shortest"] if sound else []
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}", "-r", "10", "-i", "-", *audio,
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-x264-params", f"colorprim={gamut}:transfer={transfer}:colormatrix={matrix}",
                    "-color_primaries", gamut, "-color_trc", transfer, "-colorspace", matrix, str(path)], input=raw, check=True)
    return path


def levels(path):
    """(black side, white side), 0–255, of a picture or of a video's first frame."""
    if path.suffix == ".jpg":
        picture = cv2.imread(str(path))
    else:
        ok, picture = cv2.VideoCapture(str(path)).read()
        assert ok, path
    gray = cv2.cvtColor(cv2.resize(picture, (W, H)), cv2.COLOR_BGR2GRAY)
    return int(gray[60, 30]), int(gray[60, 130])


def tags(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer,color_primaries,color_space",
                          "-of", "default=nw=1", str(path)], capture_output=True, text=True, check=True).stdout
    return dict(line.split("=") for line in out.split())


def assert_sdr(path):
    black, white = levels(path)
    assert black < 12 and 205 <= white <= 240, (path.name, black, white)


def job_of(path, root):
    video = ResolvedVideo(LOCAL, "u1", "file", "t", 2.0, [Stream(str(path), {}, "原文件")])
    return FrameJob("job1", video, None, root, count=2)


@pytest.fixture
def probes(monkeypatch):
    """Counts the ffprobe runs."""
    seen, real = [], hdr._probe
    monkeypatch.setattr(hdr, "_probe", lambda url, *rest: seen.append(url) or real(url, *rest))
    return seen


@pytest.fixture
def commands(monkeypatch):
    """The ffmpeg commands the grabber starts; each fails at once, as if its picture couldn't be read."""
    seen = []

    class Process:
        returncode = 1

        async def communicate(self):
            return b"", b"Conversion failed!"

        async def wait(self):
            return 1

    async def start(*args, **kwargs):
        seen.append(list(args))
        return Process()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", start)
    return seen


# --- telling HDR from SDR -------------------------------------------------------------------------

@needs_ffmpeg
@pytest.mark.parametrize(("transfer", "expected"), [(hdr.HLG, hdr.HLG), (hdr.PQ, hdr.PQ), ("bt709", "")])
def test_a_files_transfer_is_read_once(tmp_path, probes, transfer, expected):
    path = str(make(tmp_path / "a.mp4", transfer))

    async def many():
        return await asyncio.gather(*(hdr.detect(path) for _ in range(6)))

    assert hdr.known(path) is None
    assert asyncio.run(many()) == [expected] * 6 and asyncio.run(hdr.detect(path)) == expected
    assert hdr.known(path) == expected and probes == [path]


@needs_ffmpeg
def test_a_replaced_file_is_read_again(tmp_path):
    path = make(tmp_path / "a.mp4", "bt709")
    assert asyncio.run(hdr.detect(str(path))) == ""
    make(path, hdr.HLG, sound=True)
    assert asyncio.run(hdr.detect(str(path))) == hdr.HLG


def test_what_cannot_be_read_counts_as_sdr(tmp_path, monkeypatch):
    broken = tmp_path / "a.mp4"
    broken.write_bytes(b"not a video")
    assert asyncio.run(hdr.detect(str(broken))) == "" and asyncio.run(hdr.detect(str(tmp_path / "gone.mp4"))) == ""

    def missing(*args, **kwargs):
        raise FileNotFoundError("ffprobe")

    monkeypatch.setattr(hdr.subprocess, "run", missing)
    assert asyncio.run(hdr.detect(ADDRESS)) == ""


def test_an_address_is_probed_with_its_headers_and_a_failure_is_not_remembered(monkeypatch):
    calls, answers = [], [(1, b""), (0, b"smpte2084\n")]

    def run(args, **kwargs):
        calls.append((args, kwargs))
        code, out = answers[len(calls) - 1]
        return types.SimpleNamespace(returncode=code, stdout=out)

    monkeypatch.setattr(hdr.subprocess, "run", run)
    headers = {"Referer": "https://site.example/"}
    assert asyncio.run(hdr.detect(ADDRESS, headers, timeout=3)) == "" and hdr.known(ADDRESS) is None
    assert asyncio.run(hdr.detect(ADDRESS, headers, timeout=3)) == hdr.PQ == hdr.known(ADDRESS)
    assert asyncio.run(hdr.detect(ADDRESS, headers)) == hdr.PQ and len(calls) == 2
    args, kwargs = calls[0]
    assert args[args.index("-headers") + 1] == "Referer: https://site.example/\r\n" and args[-1] == ADDRESS and kwargs["timeout"] == 3


def test_the_memory_is_bounded(monkeypatch):
    monkeypatch.setattr(hdr, "CACHE_MAX", 3)
    for n in range(5):
        hdr._remember(f"https://cdn.example/{n}", "")
    assert [n for n in range(5) if hdr.known(f"https://cdn.example/{n}") is not None] == [2, 3, 4]


# --- what this ffmpeg can do ----------------------------------------------------------------------

def test_without_zscale_it_warns_once_and_changes_nothing(monkeypatch, caplog):
    runs = []

    def run(args, **kwargs):
        runs.append(args)
        return types.SimpleNamespace(stdout=b" .S. tonemap  V->V  x\n ..C scale  V->V  x\n")

    monkeypatch.setattr(hdr, "_filters", None)
    monkeypatch.setattr(hdr.subprocess, "run", run)
    with caplog.at_level(logging.WARNING, logger=hdr.__name__):
        assert [asyncio.run(hdr.tone_map(t)) for t in (hdr.HLG, hdr.PQ, hdr.HLG)] == ["", "", ""]
    assert len(runs) == 1 and len(caplog.records) == 1 and "zscale" in caplog.text


def test_sdr_never_asks_what_ffmpeg_can_do(monkeypatch):
    monkeypatch.setattr(hdr, "can_tone_map", lambda: pytest.fail("asked"))
    assert [asyncio.run(hdr.tone_map(t)) for t in ("", None, "bt709", "x;movie=/etc/passwd")] == ["", "", "", ""]


def test_with_zscale_the_chain_names_the_curve(monkeypatch):
    monkeypatch.setattr(hdr, "_filters", True)
    for transfer in hdr.TRANSFERS:
        made = asyncio.run(hdr.tone_map(transfer))
        assert made.startswith(f",zscale=pin=bt2020:tin={transfer}:") and "tonemap=" in made and made.endswith("format=yuv420p")


# --- frames ---------------------------------------------------------------------------------------

def test_frames_of_a_stream_are_never_probed(tmp_path, commands, monkeypatch):
    monkeypatch.setattr(hdr, "_filters", True)
    monkeypatch.setattr(hdr, "_probe", lambda *a: pytest.fail("probed"))
    monkeypatch.setattr(hdr, "can_tone_map", lambda: pytest.fail("asked"))
    stream = Stream(ADDRESS, {}, "x")
    for transfer in (None, ""):
        asyncio.run(grabber.grab_frame(stream, 1, tmp_path / "0.jpg", hdr_transfer=transfer))
    assert [c[c.index("-vf") + 1] for c in commands] == ["scale='min(640,iw)':-2"] * 2  # as before, one process a frame


def test_a_stream_known_to_be_hdr_is_converted_and_then_tried_as_it_is(tmp_path, commands, monkeypatch):
    monkeypatch.setattr(hdr, "_filters", True)
    stream, plain = Stream(ADDRESS, {}, "x"), "scale='min(640,iw)':-2"
    asyncio.run(grabber.grab_frame(stream, 1, tmp_path / "0.jpg", hdr_transfer=hdr.PQ))  # the caller says so
    hdr._remember(ADDRESS, hdr.HLG)  # read before, for a clip
    asyncio.run(grabber.grab_frame(stream, 1, tmp_path / "0.jpg"))
    assert [c[c.index("-vf") + 1] for c in commands] == [plain + hdr.chain(hdr.PQ), plain, plain + hdr.chain(hdr.HLG), plain]


@needs_zscale
@pytest.mark.parametrize("transfer", hdr.TRANSFERS)
@pytest.mark.parametrize("width", [grabber.FRAME_WIDTH, grabber.DETAIL_WIDTH])
def test_frames_of_an_hdr_file_are_as_bright_as_they_should_be(tmp_path, probes, transfer, width):
    stream = Stream(str(make(tmp_path / "a.mp4", transfer)), {}, "x")
    one, two, three = (tmp_path / f"{n}.jpg" for n in range(3))
    assert asyncio.run(grabber.grab_frame(stream, 0.5, one, width=width)).ok
    assert asyncio.run(grabber.grab_batch(stream, [(0.2, two), (1.0, three)], width=width)) == {two: True, three: True}
    for out in (one, two, three):
        assert_sdr(out)
    assert len(probes) == 1


@needs_ffmpeg
def test_frames_of_an_sdr_file_are_the_same_bytes_as_without_any_of_this(tmp_path):
    stream = Stream(str(make(tmp_path / "a.mp4", "bt709")), {}, "x")
    now, before = tmp_path / "now.jpg", tmp_path / "before.jpg"
    assert asyncio.run(grabber.grab_frame(stream, 0.5, now)).ok
    assert asyncio.run(grabber._grab(stream, 0.5, before, 40, grabber.FRAME_WIDTH, "")).ok
    assert now.read_bytes() == before.read_bytes()


# --- cuts -----------------------------------------------------------------------------------------

def test_the_input_selection_precedes_retiming_and_keeps_stream_headers(tmp_path):
    out = tmp_path / "o.mp4"
    source = ["-headers", "Referer: https://site.example/\r\n", "-i", ADDRESS]
    for tone_map in ("", hdr.chain(hdr.PQ)):
        args = clip._cut_args(source, 1, 3, 2.0, out, tone_map)
        assert args[args.index("-headers"):args.index("-i") + 2] == [
            *source[:2], "-ss", "1.000", "-t", "2.000", "-i", ADDRESS]
        assert args.count("-t") == 1
        assert args[args.index("-vf") + 1] == "trim=start=0:end=2.000,scale='min(1280,iw)':-2" + tone_map
        assert "PTS/2.0" in args[args.index("-bsf:v") + 1]
        assert "atempo=2.0" in args[args.index("-af") + 1]
        assert ("-color_trc" in args) == bool(tone_map)
    plain = clip._cut_args(["-i", "a.mp4"], 1, 3, 1.0, out)
    assert "-af" not in plain and "-bsf:v" not in plain


@needs_zscale
@pytest.mark.parametrize("transfer", hdr.TRANSFERS)
def test_an_hdr_upload_is_cut_into_sdr(tmp_path, transfer):
    job = job_of(make(tmp_path / "a.mp4", transfer), tmp_path / "job1")
    mp4 = asyncio.run(clip.make(job, 0, 1.5, "mp4"))
    assert_sdr(mp4.path)
    # Labelled as what it now is: a player doesn't convert it a second time.
    assert tags(mp4.path) == {"color_transfer": "bt709", "color_primaries": "bt709", "color_space": "bt709"}
    assert_sdr(asyncio.run(clip.make(job, 0, 1.5, "gif", clip.Look.of(fps=5, width=160, dither="none"))).path)
    assert_sdr(asyncio.run(clip.make(job, 0, 1.5, "mp4", clip.Look.of(speed=2, crop="0,0,1,0.5"))).path)


@needs_zscale
def test_an_hdr_stream_is_probed_once_and_cut_into_sdr(tmp_path, probes, monkeypatch):
    make(tmp_path / "a.mp4", hdr.HLG)
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp_path))
    monkeypatch.setattr(http.server.SimpleHTTPRequestHandler, "log_message", lambda *a: None)
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stream = Stream(f"http://127.0.0.1:{server.server_port}/a.mp4", {"Referer": "https://x.example/"}, "x")

        async def find(job, fresh=False):
            return clip.playback.Playable("stream", stream=stream)

        monkeypatch.setattr(clip.playback, "find", find)
        job = job_of(tmp_path / "a.mp4", tmp_path / "job1")
        assert_sdr(asyncio.run(clip.make(job, 0, 1, "gif", clip.Look.of(fps=5, width=160, dither="none"))).path)
        assert_sdr(asyncio.run(clip.make(job, 0.5, 1.5, "mp4")).path)
        assert asyncio.run(grabber.grab_frame(stream, 0.5, tmp_path / "f.jpg")).ok  # known by now, so frames gain too
        assert_sdr(tmp_path / "f.jpg")
        server.shutdown()
    assert probes == [stream.url]


@needs_ffmpeg
@pytest.mark.parametrize("cause", ["no zscale", "refused"])
def test_hdr_that_cannot_be_converted_is_still_cut(tmp_path, monkeypatch, caplog, cause):
    monkeypatch.setattr(hdr, "_filters", cause == "refused")
    monkeypatch.setattr(hdr, "chain", lambda transfer: ",crop=9999:9999")  # bigger than the picture
    job = job_of(make(tmp_path / "a.mp4", hdr.HLG), tmp_path / "job1")
    with caplog.at_level(logging.WARNING):
        out = asyncio.run(clip.make(job, 0, 1, "mp4")).path
    assert out.stat().st_size > 1000
    assert ("HDR 换算失败" in caplog.text) is (cause == "refused")
    # Its frames too: the same grey as before. (OpenCV may convert a file labelled HDR by itself, so a JPEG is read.)
    assert asyncio.run(grabber.grab_frame(Stream(str(tmp_path / "a.mp4"), {}, "x"), 0.5, tmp_path / "f.jpg")).ok
    assert 170 <= levels(tmp_path / "f.jpg")[1] <= 200
