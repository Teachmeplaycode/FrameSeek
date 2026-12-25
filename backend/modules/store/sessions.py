"""Saved video jobs in SQLite, with their frame states and conversation membership.

A session outlives the in-memory FrameJob: after a restart the job is rebuilt from here (without
stream addresses), so its frames can still be viewed and questioned.
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path

from modules.frames import FrameJob, sampling
from modules.frames.job import Slot
from modules.tutorials.context_terms import ContextTerms
from modules.screentext import DISABLED_MESSAGE, ScreenText
from modules.transcript import Transcript
from modules.video_source import Part, ResolvedVideo, Resolver

HISTORY_TURNS = 4  # earlier question/answer pairs sent back to the model

SCHEMA = """
CREATE TABLE IF NOT EXISTS session_folders (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created REAL NOT NULL,
  updated REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS session_folders_owner ON session_folders(owner, sort_order, created);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  created REAL NOT NULL,
  updated REAL NOT NULL,
  source TEXT NOT NULL,           -- what the user pasted
  task TEXT NOT NULL DEFAULT '',  -- the question typed on the import screen
  video TEXT NOT NULL,            -- ResolvedVideo.public() + resolver-private `extra`
  slots TEXT NOT NULL,            -- [{index, time, status, reason}]
  transcript TEXT,                -- Transcript.as_dict(): {status, message, segments: [{start, end, text}]}
  screentext TEXT,                -- ScreenText.as_dict(): {status, message, segments: [{start, end, text, pos}]}
  context_terms TEXT,             -- ContextTerms.as_dict(): {software, terms, shortcuts, applied_events}
  material_revision INTEGER NOT NULL DEFAULT 0,
  owner TEXT NOT NULL DEFAULT '', -- the visitor who made it in the public demo (modules/accounts/visitors); '' locally
  parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  source_order INTEGER NOT NULL DEFAULT 0,
  folder_id TEXT REFERENCES session_folders(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  created REAL NOT NULL,
  role TEXT NOT NULL,             -- user | assistant
  content TEXT NOT NULL,          -- question, or the answer text
  status TEXT NOT NULL DEFAULT 'done',  -- assistant: done | error | stopped
  data TEXT NOT NULL DEFAULT '{}' -- user: {frames: [index]}; assistant: {events: [non-delta §9.2 events]}
);
CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id, id);
-- Previous local overviews are loaded on demand only. The current answer stays in messages.
CREATE TABLE IF NOT EXISTS overview_versions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  PRIMARY KEY(message_id, version)
);
-- Every typed decision (modules/decide), kept for calibration and possible fine-tuning later.
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created REAL NOT NULL,
  task TEXT NOT NULL,             -- e.g. source_reliability, research_intent, injection
  model TEXT NOT NULL,
  state TEXT NOT NULL,
  question TEXT NOT NULL,         -- {instructions, criteria}
  probabilities TEXT NOT NULL,    -- {option: p}
  latency_ms REAL,
  label TEXT                      -- the correct option, when someone reviews it
);
"""


class SessionStore:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self.db = sqlite3.connect(path, check_same_thread=False, timeout=5.0)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode = WAL")
        self.db.execute("PRAGMA synchronous = NORMAL")
        self.db.execute("PRAGMA busy_timeout = 5000")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(SCHEMA)
        # A second API worker may be opening the same legacy database. Read the
        # column list only after obtaining the SQLite write lock for this migration.
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self._migrate_sessions()
        self._fts_tokenizer: str | None = None
        self._init_fts()

    def _migrate_sessions(self) -> None:
        columns = {row["name"] for row in self.db.execute("PRAGMA table_info(sessions)")}
        if "transcript" not in columns:  # databases created before transcription existed
            self.db.execute("ALTER TABLE sessions ADD COLUMN transcript TEXT")
        if "screentext" not in columns:  # ... and before on-screen text
            self.db.execute("ALTER TABLE sessions ADD COLUMN screentext TEXT")
        if "context_terms" not in columns:  # ... and before tutorial context terms
            self.db.execute("ALTER TABLE sessions ADD COLUMN context_terms TEXT")
        if "material_revision" not in columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN material_revision INTEGER NOT NULL DEFAULT 0")
        if "owner" not in columns:  # ... and before the public demo kept visitors apart
            self.db.execute("ALTER TABLE sessions ADD COLUMN owner TEXT NOT NULL DEFAULT ''")
        if "parent_id" not in columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE")
        if "source_order" not in columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN source_order INTEGER NOT NULL DEFAULT 0")
        if "folder_id" not in columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN folder_id TEXT REFERENCES session_folders(id) ON DELETE SET NULL")
        self.db.execute("CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_id, source_order, created)")
        self.db.execute("CREATE INDEX IF NOT EXISTS sessions_folder ON sessions(folder_id)")
        self.db.execute("CREATE INDEX IF NOT EXISTS sessions_owner_updated ON sessions(owner, updated DESC)")
        self.db.execute("CREATE INDEX IF NOT EXISTS sessions_parent_updated ON sessions(parent_id, updated DESC)")

    def _init_fts(self) -> None:
        """Create and backfill SQLite FTS5 index over messages.content with trigram fallback."""
        with self._lock, self.db:
            existing_sql = self.db.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'"
            ).fetchone()
            if existing_sql is not None:
                ddl = (existing_sql["sql"] or "").lower()
                self._fts_tokenizer = "trigram" if "trigram" in ddl else "unicode61"
            else:
                for tokenizer in ("trigram", "unicode61"):
                    try:
                        self.db.execute(
                            f"CREATE VIRTUAL TABLE messages_fts USING fts5("
                            f"content, content='messages', content_rowid='id', tokenize='{tokenizer}')"
                        )
                        self._fts_tokenizer = tokenizer
                        break
                    except sqlite3.OperationalError:
                        continue
            if not self._fts_tokenizer:
                return
            self.db.executescript(
                """
                CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
                  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
                END;
                CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
                  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
                END;
                CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
                  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
                  INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
                END;
                """
            )
            has_messages = self.db.execute("SELECT 1 FROM messages LIMIT 1").fetchone() is not None
            has_indexed = self.db.execute("SELECT 1 FROM messages_fts_docsize LIMIT 1").fetchone() is not None
            if has_messages and not has_indexed:
                self.db.execute("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")

    def close(self) -> None:
        with self._lock:
            self.db.close()

    # ---- sessions ------------------------------------------------------------------------
    def create(self, job: FrameJob, source: str, task: str = "", owner: str = "", *,
               parent_id: str | None = None, source_order: int = 0) -> None:
        now = time.time()
        # NULL identifies a legacy session. Save pending work atomically with the new job.
        transcript = json.dumps(job.transcript.as_dict(), ensure_ascii=False) if job.transcript is not None else None
        screentext = json.dumps(job.screentext.as_dict(), ensure_ascii=False) if job.screentext is not None else None
        with self._lock, self.db:
            self.db.execute(
                """INSERT INTO sessions (id, created, updated, source, task, video, slots, owner, transcript, screentext, parent_id, source_order)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (job.id, now, now, source, task, json.dumps(video_record(job.video), ensure_ascii=False),
                 slots_json(job), owner, transcript, screentext, parent_id, source_order))
            if parent_id:
                self.db.execute("UPDATE sessions SET updated = ? WHERE id = ?", (now, parent_id))
        job.material_revision = 0

    def conversation_id(self, job_id: str) -> str | None:
        with self._lock:
            row = self.db.execute("SELECT COALESCE(parent_id, id) FROM sessions WHERE id = ?", (job_id,)).fetchone()
        return row[0] if row else None

    def children(self, session_id: str) -> list[str]:
        with self._lock:
            return [r[0] for r in self.db.execute("""
                SELECT id FROM sessions WHERE parent_id = ? ORDER BY source_order, created, id""", (session_id,))]

    def save_slots(self, job: FrameJob) -> None:
        with self._lock, self.db:
            saved = self.db.execute(
                "UPDATE sessions SET slots=?, material_revision=material_revision+1 WHERE id=? AND material_revision=?",
                (slots_json(job), job.id, job.material_revision))
            if saved.rowcount:
                job.material_revision += 1

    def _save_material(self, job: FrameJob, field: str) -> bool:
        """A worker restored before a retry or edit must not replace the new material on exit."""
        if field not in {"transcript", "screentext", "context_terms"}:
            raise ValueError(field)
        with self._lock:
            payload = json.dumps(getattr(job, field).as_dict(), ensure_ascii=False)
            with self.db:
                saved = self.db.execute(
                    f"UPDATE sessions SET {field}=?, material_revision=material_revision+1 "
                    "WHERE id=? AND material_revision=?", (payload, job.id, job.material_revision))
            if not saved.rowcount:
                return False
            job.material_revision += 1
            return True

    def save_transcript(self, job: FrameJob) -> bool:
        return self._save_material(job, "transcript")

    def save_screentext(self, job: FrameJob) -> bool:
        return self._save_material(job, "screentext")

    def save_entity_review(self, job: FrameJob, revision: int, owner: str) -> bool:
        """The local word list and its decisions must survive a restart as a single revision."""
        with self._lock, self.db:
            return bool(self.db.execute("""
                UPDATE sessions SET transcript=?, context_terms=?, material_revision=material_revision+1
                WHERE id=? AND owner=? AND material_revision=?
                    AND COALESCE(json_extract(transcript, '$.entity_review.revision'), 0)=?
            """, (json.dumps(job.transcript.as_dict(), ensure_ascii=False),
                  json.dumps(job.context_terms.as_dict(), ensure_ascii=False), job.id, owner,
                  job.material_revision, revision)).rowcount)

    def save_context_terms(self, job: FrameJob) -> bool:
        return getattr(job, "context_terms", None) is not None and self._save_material(job, "context_terms")

    def exists(self, session_id: str) -> bool:
        with self._lock:
            return self.db.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone() is not None

    def owner(self, session_id: str) -> str | None:
        with self._lock:
            row = self.db.execute("SELECT owner FROM sessions WHERE id = ?", (session_id,)).fetchone()
        return None if row is None else row[0]

    def reassign(self, old: str, new: str) -> int:
        """Give `old`'s sessions and folders to `new` (a browser signing in to an account); how many sessions moved."""
        with self._lock, self.db:
            self.db.execute("UPDATE session_folders SET owner = ? WHERE owner = ?", (new, old))
            return self.db.execute("UPDATE sessions SET owner = ? WHERE owner = ?", (new, old)).rowcount

    def ids(self) -> set[str]:
        with self._lock:
            return {row[0] for row in self.db.execute("SELECT id FROM sessions")}

    def delete(self, session_id: str) -> None:
        with self._lock, self.db:
            self.db.execute("DELETE FROM sessions WHERE id = ?", (session_id,))

    def get(self, session_id: str) -> sqlite3.Row | None:
        with self._lock:
            return self.db.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()

    def list(self, limit: int = 50, owner: str | None = None, *, include_attached: bool = False) -> list[dict]:
        """Most recently used first; only `owner`'s when given."""
        clauses: list[str] = []
        params: list[object] = []
        if owner is not None:
            clauses.append("s.owner = ?")
            params.append(owner)
        if not include_attached:
            clauses.append("s.parent_id IS NULL")
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(limit)
        with self._lock:
            rows = self.db.execute(f"""
            SELECT s.id, s.created, s.updated, s.folder_id, s.video, s.slots, json_extract(s.transcript, '$.status') AS transcript,
                   (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id AND m.role = 'user') AS questions,
                   (SELECT content FROM messages m WHERE m.session_id = s.id AND m.role = 'user'
                     ORDER BY m.id DESC LIMIT 1) AS last_question,
                   (SELECT json_extract(m.data, '$.command') FROM messages m WHERE m.session_id = s.id AND m.role = 'user'
                     ORDER BY m.id DESC LIMIT 1) AS last_command
            FROM sessions s {where_sql}
            ORDER BY s.updated DESC LIMIT ?""", params).fetchall()
        items = []
        for row in rows:
            video, slots = json.loads(row["video"]), json.loads(row["slots"])
            ok = [s["index"] for s in slots if s["status"] == "ok"]
            last_question = row["last_question"] or ""
            if not last_question and row["last_command"]:
                from modules.agent.commands import command_label
                command = command_label(row["last_command"])
                last_question = f"/{command}" if command else ""
            items.append({
                "id": row["id"], "created": row["created"], "updated": row["updated"],
                "folder_id": row["folder_id"],
                "title": video["title"], "author": video["author"], "platform": video["platform"],
                "video_id": video["video_id"], "part": video["part"], "duration": video["duration"],
                "kind": video.get("kind") or "video", "image_count": video.get("image_count") or 0,
                "frames_ok": len(ok), "frames_total": len(slots),
                "cover_index": ok[len(ok) // 2] if ok else None, "transcript": row["transcript"],
                "questions": row["questions"], "last_question": last_question,
            })
        return items

    # ---- folders -------------------------------------------------------------------------
    @staticmethod
    def _folder_dict(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "name": row["name"],
            "sort_order": row["sort_order"],
            "created": row["created"],
            "updated": row["updated"],
        }

    def list_folders(self, owner: str | None = None) -> list[dict]:
        with self._lock:
            rows = self.db.execute(
                """SELECT id, name, sort_order, created, updated
                   FROM session_folders
                   WHERE (? IS NULL OR owner = ?)
                   ORDER BY sort_order ASC, created ASC, id ASC""",
                (owner, owner),
            ).fetchall()
        return [self._folder_dict(row) for row in rows]

    def get_folder(self, folder_id: str, owner: str | None = None) -> dict | None:
        with self._lock:
            row = self.db.execute(
                """SELECT id, owner, name, sort_order, created, updated
                   FROM session_folders WHERE id = ?""",
                (folder_id,),
            ).fetchone()
        if row is None or (owner is not None and row["owner"] != owner):
            return None
        return self._folder_dict(row)

    def create_folder(self, name: str, owner: str = "") -> dict:
        clean_name = name.strip()
        folder_id = uuid.uuid4().hex[:12]
        now = time.time()
        with self._lock, self.db:
            next_order = self.db.execute(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM session_folders WHERE owner = ?",
                (owner,),
            ).fetchone()[0]
            self.db.execute(
                """INSERT INTO session_folders (id, owner, name, sort_order, created, updated)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (folder_id, owner, clean_name, next_order, now, now),
            )
        return {"id": folder_id, "name": clean_name, "sort_order": next_order, "created": now, "updated": now}

    def rename_folder(self, folder_id: str, name: str, owner: str | None = None) -> dict | None:
        with self._lock, self.db:
            if self.get_folder(folder_id, owner=owner) is None:
                return None
            clean_name = name.strip()
            now = time.time()
            self.db.execute(
                "UPDATE session_folders SET name = ?, updated = ? WHERE id = ?",
                (clean_name, now, folder_id),
            )
            return self.get_folder(folder_id, owner=owner)

    def delete_folder(self, folder_id: str, owner: str | None = None) -> bool:
        with self._lock, self.db:
            if self.get_folder(folder_id, owner=owner) is None:
                return False
            self.db.execute("UPDATE sessions SET folder_id = NULL WHERE folder_id = ?", (folder_id,))
            self.db.execute("DELETE FROM session_folders WHERE id = ?", (folder_id,))
        return True

    def move_session(self, session_id: str, folder_id: str | None, owner: str | None = None) -> bool:
        with self._lock, self.db:
            root_id = self.conversation_id(session_id) or session_id
            row = self.db.execute("SELECT id, owner FROM sessions WHERE id = ?", (root_id,)).fetchone()
            if row is None or (owner is not None and row["owner"] != owner):
                return False
            if folder_id is not None:
                folder_owner = owner if owner is not None else row["owner"]
                if self.get_folder(folder_id, owner=folder_owner) is None:
                    return False
            self.db.execute("UPDATE sessions SET folder_id = ? WHERE id = ?", (folder_id, root_id))
        return True

    def restore(self, session_id: str, resolver: Resolver, root: Path) -> FrameJob | None:
        """Rebuild a FrameJob from a saved session. It has no stream addresses until re-resolved."""
        row = self.get(session_id)
        if row is None:
            return None
        video = video_from_record(json.loads(row["video"]))
        saved = json.loads(row["slots"])
        job = FrameJob(session_id, video, resolver, root, count=len(saved))
        job.slots = [Slot(s["index"], s["time"], s["status"], s["reason"]) for s in saved]
        for slot in job.slots:
            if slot.status == "pending" or (slot.status == "ok" and not job.frame_path(slot.index).is_file()):
                # Sampling was cut off by the restart, or the file is gone.
                slot.status, slot.reason = "missing", "interrupted"
        job.created = row["created"]
        job.restored = True
        job.material_revision = row["material_revision"]
        job.transcript = Transcript.from_dict(json.loads(row["transcript"]) if row["transcript"] else None, job_id=session_id)
        job.screentext = ScreenText.from_dict(json.loads(row["screentext"]) if row["screentext"] else None)
        raw_ctx = row["context_terms"] if "context_terms" in row.keys() else None
        job.context_terms = ContextTerms.from_dict(json.loads(raw_ctx) if raw_ctx else None)
        if sampling.saved(video).get("ocr_fps") == 0 and not job.screentext.segments:
            job.screentext = ScreenText("disabled", DISABLED_MESSAGE)
        return job

    # ---- decisions -----------------------------------------------------------------------
    def log_decision(self, task: str, state: str, question: dict, decision) -> None:
        with self._lock, self.db:
            self.db.execute(
                "INSERT INTO decisions (created, task, model, state, question, probabilities, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (time.time(), task, decision.model, state, json.dumps(question, ensure_ascii=False),
                 json.dumps({k: round(v, 4) for k, v in decision.probabilities.items()}), decision.latency_ms))

    # ---- messages ------------------------------------------------------------------------
    def add_message(self, session_id: str, role: str, content: str, *, status: str = "done", data: dict | None = None) -> int:
        now = time.time()
        with self._lock, self.db:
            inserted = self.db.execute(
                "INSERT INTO messages (session_id, created, role, content, status, data) VALUES (?, ?, ?, ?, ?, ?)",
                (session_id, now, role, content, status, json.dumps(data or {}, ensure_ascii=False)))
            self.db.execute("UPDATE sessions SET updated = ? WHERE id = ?", (now, session_id))
            return inserted.lastrowid

    def add_turn_message(self, session_id: str, role: str, content: str, *, status: str = "done", data: dict) -> int:
        """One question per turn and one answer per source, even when the streams arrive out of order."""
        now = time.time()
        source_id = (data.get("source") or {}).get("id")
        with self._lock, self.db:
            inserted = self.db.execute("""
                INSERT INTO messages (session_id, created, role, content, status, data)
                SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
                  SELECT 1 FROM messages WHERE session_id = ? AND role = ?
                    AND json_extract(data, '$.turn_id') = ? AND json_extract(data, '$.source.id') IS ?
                )""", (session_id, now, role, content, status, json.dumps(data, ensure_ascii=False),
                       session_id, role, data["turn_id"], source_id))
            if inserted.rowcount:
                self.db.execute("UPDATE sessions SET updated = ? WHERE id = ?", (now, session_id))
                return inserted.lastrowid
            return self.db.execute(
                "SELECT id FROM messages WHERE session_id = ? AND role = ? "
                "AND json_extract(data, '$.turn_id') = ? AND json_extract(data, '$.source.id') IS ?",
                (session_id, role, data["turn_id"], source_id)).fetchone()["id"]

    def turn_answer(self, session_id: str, turn_id: str, job_id: str) -> dict | None:
        """The durable side of a grouped turn can outlive the transport replay window."""
        with self._lock:
            row = self.db.execute("""
                SELECT status, content, data FROM messages WHERE session_id=? AND role='assistant'
                AND json_extract(data, '$.turn_id')=? AND json_extract(data, '$.source.id')=?
            """, (session_id, turn_id, job_id)).fetchone()
        if row:
            return {**json.loads(row["data"]), "status": row["status"], "content": row["content"]}
        return None

    def messages(self, session_id: str) -> list[dict]:
        with self._lock:
            rows = self.db.execute(
                "SELECT id, created, role, content, status, data FROM messages WHERE session_id = ? ORDER BY id", (session_id,)).fetchall()
        return [{"id": r["id"], "created": r["created"], "role": r["role"], "content": r["content"],
                 "status": r["status"], **json.loads(r["data"])} for r in rows]

    def overviews(self, job_id: str, key: str | None = None) -> list[dict]:
        """Read only system-managed answers. An edited message no longer belongs to the updater."""
        with self._lock:
            rows = self.db.execute("""
                SELECT id, content, data FROM messages WHERE session_id = ?
                  AND role = 'assistant' AND status = 'done'
                  AND json_extract(data, '$.events[#-1].overview.job_id') = ?
                  AND (? IS NULL OR json_extract(data, '$.events[#-1].overview.id') = ?)
            """, (self.conversation_id(job_id), job_id, key, key)).fetchall()
        result = []
        for row in rows:
            data = json.loads(row["data"])
            if row["content"] == "".join(event["delta"] for event in data["events"]
                                         if event["type"] == "assistant.message.delta"):
                result.append({**data, "id": row["id"], "role": "assistant", "status": "done", "content": row["content"]})
        return result

    def overview_version(self, message_id: int, version: int) -> dict | None:
        with self._lock:
            row = self.db.execute("SELECT snapshot FROM overview_versions WHERE message_id=? AND version=?",
                                  (message_id, version)).fetchone()
        return json.loads(row["snapshot"]) if row else None

    def update_overview(self, old: dict, events: list[dict], *, material_revision: int | None = None) -> bool:
        """A new rendering requires the same source generation. Controls only change the message."""
        before, after = old["events"][-1]["overview"], events[-1]["overview"]
        content = "".join(e["delta"] for e in events if e["type"] == "assistant.message.delta")
        with self._lock, self.db:
            changed = self.db.execute("""
                UPDATE messages SET content=?, data=json_set(data, '$.events', json(?))
                  WHERE id=? AND content=? AND role='assistant' AND status='done'
                  AND json_extract(data, '$.events[#-1].overview.id')=?
                  AND json_extract(data, '$.events[#-1].overview.revision')=?
                  AND (? IS NULL OR EXISTS (
                      SELECT 1 FROM sessions WHERE id=? AND material_revision=?
                  ))
            """, (content, json.dumps(events, ensure_ascii=False), old["id"], old["content"],
                  before["id"], before["revision"], material_revision, before["job_id"], material_revision)).rowcount
            if changed and after["version"] != before["version"]:
                snapshot = {"overview": before, "content": old["content"],
                            "items": next((e["items"] for e in old["events"] if e["type"] == "evidence.checked"), [])}
                self.db.execute("INSERT INTO overview_versions VALUES (?, ?, ?)",
                                (old["id"], before["version"], json.dumps(snapshot, ensure_ascii=False)))
            return bool(changed)

    def conversation_messages(self, session_id: str, source_id: str | None = None) -> list[dict]:
        """Order each turn by its question and sources. A source-specific reader gets only its answers."""
        ordered = []
        turns = {}
        for message in self.messages(session_id):
            turn_id = message.get("turn_id")
            # A grouped question is shared by the sources that answered it.
            if (source_id and (not turn_id or message["role"] == "assistant")
                    and message_source_id(message, session_id) != source_id):
                continue
            if not turn_id:
                ordered.append([message])
                continue
            if turn_id not in turns:
                turns[turn_id] = []
                ordered.append(turns[turn_id])
            turns[turn_id].append(message)
        result = []
        for group in ordered:
            if source_id and group[0].get("turn_id") and not any(m["role"] == "assistant" for m in group):
                continue
            result.extend(sorted(group, key=lambda m: m.get("source_order", -1)))
        return result

    def source_messages(self, job_id: str) -> list[dict]:
        return self.conversation_messages(self.conversation_id(job_id) or job_id, job_id)

    def framed(self, job_id: str) -> list[tuple[float, float]]:
        """Hand replays on this source since its last question, oldest first."""
        root_id = self.conversation_id(job_id) or job_id
        out = []
        for row in reversed(self.messages(root_id)):
            if message_source_id(row, root_id) != job_id:
                continue
            if row.get("manual") != "replay":
                break
            data = next((e.get("data") for e in row.get("events", []) if e.get("type") == "tool_call.output"), None) or {}
            if isinstance(data.get("start"), (int, float)) and isinstance(data.get("end"), (int, float)):
                out.append((float(data["start"]), float(data["end"])))
        return out[::-1]

    def history(self, session_id: str, turns: int = HISTORY_TURNS, *, source_id: str | None = None) -> list[dict]:
        """Completed question/answer pairs, oldest first, as chat messages."""
        pairs = []
        rows = self.conversation_messages(session_id, source_id or session_id)
        for question, answer in zip(rows, rows[1:]):
            if question["role"] == "user" and answer["role"] == "assistant" and answer["status"] == "done" and answer["content"]:
                content = question["content"]
                if question.get("command"):
                    from modules.agent.commands import ARCHIVED_COMMANDS, compose_question
                    command = question["command"]
                    if isinstance(command, str) and command in ARCHIVED_COMMANDS:
                        content = content or f"此前所选任务 /{command}（已下线）"
                    else:
                        content = compose_question(command, content, web=question.get("web", True),
                                                   papers=question.get("papers", True))
                pairs.append([{"role": "user", "content": content},
                              {"role": "assistant", "content": answer["content"]}])
        return [m for pair in pairs[-turns:] for m in pair]

    # ---- full-text search ----------------------------------------------------------------
    def search_messages(self, tokens: list[str], *, owner: str | None = None, limit: int = 10) -> list[dict]:
        """Search completed chat messages with SQLite FTS5 + owner multi-tenant isolation."""
        clean_tokens = [tok.strip() for tok in tokens if tok and tok.strip()][:6]
        if not clean_tokens:
            return []
        capped = max(1, min(int(limit), 30))
        fts_tokens = [tok for tok in clean_tokens if len(tok) >= 3] if self._fts_tokenizer == "trigram" else []
        where: list[str] = ["m.status = 'done'", "m.content != ''"]
        params: list[object] = []

        if owner is not None:
            where.append("COALESCE(root.owner, s.owner) = ?")
            params.append(owner)

        use_fts = bool(fts_tokens)
        if use_fts:
            fts_query = " ".join('"' + tok.replace('"', '""') + '"' for tok in fts_tokens)
            where.append("messages_fts MATCH ?")
            params.append(fts_query)
        for tok in clean_tokens:
            where.append("instr(lower(m.content), lower(?)) > 0")
            params.append(tok)

        from_clause = (
            "FROM messages_fts "
            "JOIN messages m ON m.id = messages_fts.rowid "
            "JOIN sessions s ON s.id = m.session_id "
            "LEFT JOIN sessions root ON root.id = s.parent_id"
            if use_fts
            else
            "FROM messages m "
            "JOIN sessions s ON s.id = m.session_id "
            "LEFT JOIN sessions root ON root.id = s.parent_id"
        )
        order_clause = (
            "ORDER BY bm25(messages_fts), m.created DESC, m.id DESC"
            if use_fts
            else "ORDER BY m.created DESC, m.id DESC"
        )
        params.append(capped)
        sql = f"""
            SELECT m.id,
                   COALESCE(root.id, s.id) AS root_session_id,
                   COALESCE(root.video, s.video) AS root_video,
                   m.role,
                   m.content,
                   m.data,
                   m.created
            {from_clause}
            WHERE {' AND '.join(where)}
            {order_clause}
            LIMIT ?
        """
        with self._lock:
            rows = self.db.execute(sql, params).fetchall()
        results: list[dict] = []
        for row in rows:
            try:
                title = json.loads(row["root_video"]).get("title") or "未命名会话"
            except (TypeError, ValueError):
                title = "未命名会话"
            try:
                msg_data = json.loads(row["data"]) if row["data"] else {}
            except (TypeError, ValueError):
                msg_data = {}
            source_id = message_source_id(msg_data if isinstance(msg_data, dict) else {}, row["root_session_id"])
            results.append({
                "id": row["id"],
                "session_id": row["root_session_id"],
                "source_id": source_id,
                "session_title": title,
                "role": row["role"],
                "content": row["content"],
                "created": row["created"],
            })
        return results

    def list_searchable_sessions(self, *, owner: str | None = None, limit: int | None = None) -> list[dict]:
        """List owner-visible sessions (most recently updated first) for note scanning."""
        clauses: list[str] = []
        params: list[object] = []
        if owner is not None:
            clauses.append("COALESCE(root.owner, s.owner) = ?")
            params.append(owner)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        limit_sql = ""
        if limit is not None:
            limit_sql = "LIMIT ?"
            params.append(max(1, int(limit)))
        with self._lock:
            rows = self.db.execute(
                f"""SELECT s.id,
                           COALESCE(root.id, s.id) AS root_session_id,
                           COALESCE(root.video, s.video) AS root_video,
                           s.updated
                    FROM sessions s
                    LEFT JOIN sessions root ON root.id = s.parent_id
                    {where_sql}
                    ORDER BY s.updated DESC
                    {limit_sql}""",
                params,
            ).fetchall()
        out: list[dict] = []
        for row in rows:
            try:
                title = json.loads(row["root_video"]).get("title") or "未命名会话"
            except (TypeError, ValueError):
                title = "未命名会话"
            out.append({
                "id": row["id"],
                "session_id": row["root_session_id"],
                "title": title,
                "updated": row["updated"],
            })
        return out


def message_source_id(message: dict, root_id: str) -> str:
    return (message.get("source") or {}).get("id") or message.get("video_id") or root_id


def slots_json(job: FrameJob) -> str:
    return json.dumps([{"index": s.index, "time": s.time, "status": s.status, "reason": s.reason} for s in job.slots])


def video_record(video: ResolvedVideo) -> dict:
    record = video.public()
    record.pop("stream_count", None)
    record["extra"] = video.extra
    return record


def video_from_record(r: dict) -> ResolvedVideo:
    return ResolvedVideo(
        r["platform"], r["video_id"], r["canonical_url"], r["title"], r["duration"], [],
        part=r["part"], parts=[Part(p["index"], p["title"], p["duration"]) for p in r["parts"]],
        cover=r["cover"], author=r["author"], description=r["description"],
        playable_duration=r["playable_duration"], notes=r["notes"], extra=r.get("extra") or {})
