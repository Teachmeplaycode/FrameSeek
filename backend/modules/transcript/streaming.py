"""Bounded, versioned publication of speech from absolute PCM intervals (#313)."""
from __future__ import annotations

import asyncio
import time
from bisect import bisect_left
from operator import attrgetter

from . import asr, audio, cloud, groq_asr, qwen_asr, recovery, timing
from .audio import RATE

RANGES = ("read", "transcribed", "silence", "failed", "indexed")
BACKENDS = {"qwen-cloud", "groq", "qwen-local", "faster-whisper", "mlx"}


def enabled(backend, duration, config):
    mode = config.get("ASR_STREAMING", "auto").strip().lower()
    return backend in BACKENDS and (mode in {"1", "on", "true", "yes"}
                                    or (mode == "auto" and duration > cloud.CHUNK_SECONDS))


def initial(run):
    return {"version": 1, "job_id": run.job_id, "run_id": run.run_id, "source": "speech",
            "revision": 0, **{name: [] for name in RANGES}}


def restore(data, run):
    """Only restore the matched job/run's closed schema. Never trust additional snapshot fields."""
    if not run or not run.run_id or not isinstance(data, dict):
        return None
    result = initial(run)
    if any(data.get(key) != result[key] for key in ("version", "job_id", "run_id", "source")):
        return None
    revision = data.get("revision")
    if type(revision) is not int or not 0 <= revision <= 2 ** 53 - 1:
        return None
    result["revision"] = revision
    for key in RANGES:
        if not isinstance(data.get(key), list):
            return None
        for pair in data[key]:
            if (not isinstance(pair, list) or len(pair) != 2
                    or not all(type(v) in (int, float) for v in pair)
                    or not 0 <= pair[0] < pair[1] <= 1e12
                    or (result[key] and pair[0] <= result[key][-1][1])):
                return None
            result[key].append(pair.copy())
    return result


def _insert(ranges, start, end):
    """Coalesce overlapping or adjacent intervals, retaining every interior hole."""
    index = bisect_left(ranges, [start])
    if index and ranges[index - 1][1] >= start:
        index -= 1
    right = index
    while right < len(ranges) and ranges[right][0] <= end:
        start = min(start, ranges[right][0])
        end = max(end, ranges[right][1])
        right += 1
    return ranges[:index] + [[start, end]] + ranges[right:]


def delta(state, additions):
    # Snapshots and already-emitted events may still refer to the old immutable lists.
    coverage = state.coverage.copy()
    for name, pairs in additions.items():
        for start, end in pairs:
            coverage[name] = _insert(coverage[name], start, end)
    state.coverage = coverage
    # Do not retain O(n²) copies of the transcript or all VAD gaps in FrameJob.events.
    return {**{k: v for k, v in coverage.items() if k not in RANGES}, "delta": True, **additions}


def serialize(segment):
    # A centisecond rounding at the edge of a chunk can move its last word into the next patch.
    return {**segment.as_dict(), "start": segment.start, "end": segment.end}


def _replace(segments, start, end, new):
    """Only the two seams of a newly committed disjoint block can affect earlier rows."""
    left = bisect_left(segments, start, key=attrgetter("start"))
    right = bisect_left(segments, end, key=attrgetter("start"))
    if new and left and segments[left - 1].text == new[0].text and new[0].start - segments[left - 1].end < 1:
        left -= 1
        new[0].start = start = segments[left].start
    if new and right < len(segments) and segments[right].text == new[-1].text and segments[right].start - new[-1].end < 1:
        new[-1].end = end = max(segments[right].end, end)
        right += 1
    # Replace instead of mutating lists held by concurrent Agent readers.
    return segments[:left] + new + segments[right:], start, end


def publish(job, event, started):
    """Run synchronously between a durable per-block result and its progress notification."""
    state = job.transcript
    status = event["status"]
    if status not in {"silence", "success", "failed"}:
        return {"coverage": delta(state, {})}
    start, end = event["start"], event["end"]
    rows = recovery.take_segments(event["chunk_id"])
    for segment in rows:
        segment.start = max(start, segment.start)
        segment.end = min(end, segment.end)
    rows = [s for s in rows if s.start < s.end]
    if rows and (apply_choices := getattr(job, "apply_transcript_choices", None)):
        apply_choices(rows)
    field = "transcribed" if status == "success" else status
    changes = {field: [[start, end]]}
    if status == "success":
        changes["indexed"] = [[start, end]]
    elif rows:
        # A malformed provider response can still contain some usable timed words.
        changes["indexed"] = [[s.start, s.end] for s in rows]
    state.segments, start, end = _replace(state.segments, start, end, rows)
    if rows and "first_index_ms" not in state.stages:
        timing.note(first_index_ms=round((time.monotonic() - started) * 1000))
    state.coverage = {**state.coverage, "revision": state.coverage["revision"] + 1}
    update = delta(state, changes)
    identity = {key: update[key] for key in ("job_id", "run_id", "source", "revision")}
    return {"coverage": update, "patch": {**identity, "start": start, "end": end,
                                         "segments": [serialize(s) for s in rows]}}


async def transcribe(job, run, path, config, terms, read):
    """Use one provider, checkpoint and retry budget for all blocks in this import."""
    from . import vad

    state = job.transcript
    backend = run.requested_engine
    use_vad = await asyncio.to_thread(vad.available, config)
    workers = cloud.CONCURRENT_CHUNKS if backend in {"qwen-cloud", "groq"} else 1
    limit = min(cloud.CHUNK_SECONDS, asr._BACKEND_MAX_SECONDS[backend])
    size = round(cloud.CHUNK_SECONDS * RATE)

    async def produce(enqueue):
        async def accept(first, raw):
            if job.transcript is not state or state.diagnostics is not run:
                raise asyncio.CancelledError
            last = first + len(raw) // 2
            if run.retained:
                state.segments = []
                run.retained = False
            run.read["end"] = max(run.read["end"] or 0, last / RATE)
            update = delta(state, {"read": [[first / RATE, last / RATE]]})
            state.message = "正在读取音轨并识别语音"
            job.emit({"type": "transcript", **state.summary(), "coverage": update})
            spans = None
            if use_vad:
                detected = await asyncio.to_thread(vad.detect_speech, raw, config=config, max_seconds=limit)
                spans = detected.spans if detected.available else None
            if spans is None:
                run.planned += 1
                await enqueue(await asyncio.to_thread(cloud.pcm_chunk, first, raw))
                return
            cursor = first
            for span in spans:
                a = max(cursor, first + round(span.start * RATE))
                b = min(last, first + round(span.end * RATE))
                if b <= a:
                    continue
                if cursor < a:
                    run.planned += 1
                    run.update(cursor, a, "silence", attempts=0)
                run.planned += 1
                # Whisper must not discard short edge words with a second VAD pass.
                part = raw[2 * (a - first):2 * (b - first)]
                await enqueue(await asyncio.to_thread(cloud.pcm_chunk, a, part, vad_filtered=True))
                cursor = b
            if cursor < last:
                run.planned += 1
                run.update(cursor, last, "silence", attempts=0)

        async def fetch(stream, _path, timeout):
            return await audio.read_chunks(stream, timeout, size, accept)

        await read(fetch)

    stream = cloud.ChunkStream(produce, use_vad, workers)
    with recovery.bind_job(job), recovery.session(path, config, backend, terms, None):
        if backend in {"qwen-cloud", "groq"}:
            provider = qwen_asr if backend == "qwen-cloud" else groq_asr
            try:
                await provider.transcribe(stream, config=config, context_terms=terms)
            except cloud.CloudASRError as exc:
                if backend != "qwen-cloud" or run.read["attempts"] or not recovery.local_engines(config, backend):
                    raise
                # Provider configuration can be rejected before the first byte is read.
                # Preserve the ordinary per-block fallback policy and record its provenance.
                message = str(exc)

                async def unavailable(_chunk):
                    raise recovery.ProviderError(message, category="unavailable")

                await cloud.recognize_wav(stream, unavailable)
        else:
            await cloud.recognize_wav(stream, recovery.recognize_local)


def gaps_between(ranges, start, end):
    """Return every uncovered half-open interval inside the requested range."""
    gaps = []
    cursor = start
    for a, b in sorted(ranges):
        if a >= end:
            break
        if a > cursor:
            gaps.append((cursor, a))
        cursor = max(cursor, b)
    if cursor < end:
        gaps.append((cursor, end))
    return gaps


def missing(coverage, start, end):
    if not coverage:
        return []
    return gaps_between(coverage["transcribed"] + coverage["silence"], start, end)
