"""Send the handoff directly or wait for an optional branch query in the same Codex thread."""

import ctypes as ct
from datetime import datetime
import json
import os
import re
import subprocess
import sys
import time
import unicodedata
from ctypes import wintypes as w
from pathlib import Path

kernel = ct.WinDLL("kernel32", use_last_error=True)
kernel.CreateFileW.restype = w.HANDLE
rm = ct.WinDLL("rstrtmgr")
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}")
UNAVAILABLE = 10
BUSY = 11
NEW_ECHO_TIMEOUT = 13
NEW_ECHO_CHANGED = 14
NEW_THREAD_TIMEOUT = 15
NEW_COMPOSER_TIMEOUT = 16
HANDOFF_UNCONFIRMED = 17
NEW_THREAD_ACTIVE = 18
NEW_WRITER_TIMEOUT = 19
# Non-sensitive helper exit codes. Keep in sync with launch.mjs.
LAYOUT = 20
WRONG_MODEL = 21
NOT_EMPTY = 22
NO_LIMIT = 23
CHANGED = 24
NOT_FOCUSED = 25
BACKGROUND = 28  # source still open, no keystrokes sent, use an independent tab
ATTACH_RETRY = 29
DIVIDERS = "│┃║▏▕"
SIDEBAR_HINT = "ctrl+x a focus Command Center"
IO_STAGES = {"output": 1, "geometry": 2, "read": 3, "input": 4, "write": 5, "file": 6, "cursor": 7}
CONSOLE_ACCESS = 0x80000000 | 0x40000000  # GENERIC_READ | GENERIC_WRITE


class UniqueProcess(ct.Structure):
    _fields_ = [("pid", w.DWORD), ("created", w.FILETIME)]


class ProcessInfo(ct.Structure):
    _fields_ = [
        ("process", UniqueProcess), ("app", w.WCHAR * 256), ("service", w.WCHAR * 64),
        ("kind", w.DWORD), ("status", w.DWORD), ("session", w.DWORD), ("restart", w.BOOL)
    ]


def codex_owner(file):
    """Ask Restart Manager which Codex holds this file. Never select by window title."""
    handle = w.DWORD()
    key = ct.create_unicode_buffer(33)
    if not file.is_file() or rm.RmStartSession(ct.byref(handle), 0, key):
        return None
    try:
        paths = (w.LPCWSTR * 1)(str(file))
        if rm.RmRegisterResources(handle, 1, paths, 0, None, 0, None):
            return None
        count = w.UINT(16)
        entries = (ProcessInfo * count.value)()
        if rm.RmGetList(handle, ct.byref(w.UINT()), ct.byref(count), entries, ct.byref(w.DWORD())):
            return None
        owners = [e.process.pid for e in entries[:count.value] if e.app.lower() == "codex.exe"]
        return owners[0] if len(owners) == 1 else None
    finally:
        rm.RmEndSession(handle)


class Coord(ct.Structure):
    _fields_ = [("x", w.SHORT), ("y", w.SHORT)]


class ScreenInfo(ct.Structure):
    _fields_ = [
        ("size", Coord), ("cursor", Coord), ("attr", w.WORD),
        ("window", w.SHORT * 4), ("maximum", Coord)
    ]


class CursorInfo(ct.Structure):
    _fields_ = [("size", w.DWORD), ("visible", w.BOOL)]


class Key(ct.Structure):
    _fields_ = [
        ("type", w.WORD), ("pressed", w.BOOL), ("repeat", w.WORD),
        ("code", w.WORD), ("scan", w.WORD), ("char", w.WCHAR), ("mods", w.DWORD)
    ]


kernel.CreateFileW.argtypes = (w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE)
kernel.ReadConsoleOutputCharacterW.argtypes = (w.HANDLE, w.LPWSTR, w.DWORD, Coord, ct.POINTER(w.DWORD))
kernel.GetConsoleScreenBufferInfo.argtypes = (w.HANDLE, ct.POINTER(ScreenInfo))
kernel.GetConsoleCursorInfo.argtypes = (w.HANDLE, ct.POINTER(CursorInfo))
kernel.WriteConsoleInputW.argtypes = (w.HANDLE, ct.POINTER(Key), w.DWORD, ct.POINTER(w.DWORD))


class ConsoleError(OSError):
    def __init__(self, stage, code):
        super().__init__(code, stage)
        self.stage = stage
        self.code = code


def checked(stage, function, *args):
    try:
        result = function(*args)
    except OSError as exc:
        raise ConsoleError(stage, getattr(exc, "winerror", None) or 0) from exc
    if not result or result == w.HANDLE(-1).value:
        raise ConsoleError(stage, ct.get_last_error())
    return result


def io_failure(stage, code, before_input=False):
    # Bun exposes only the low byte of a child's status. Keep the operation
    # in that byte and send the Win32 number separately, with no user text.
    if sys.stderr and not sys.stderr.isatty():
        try:
            print("pirten-win32=" + str(code & 0xffffffff), file=sys.stderr, flush=True)
        except OSError:
            pass
    return (40 if before_input else 30) + IO_STAGES[stage]


def attached(pid):
    ids = (w.DWORD * 64)()
    count = kernel.GetConsoleProcessList(ids, len(ids))
    return 0 < count <= len(ids) and pid in ids[:count]


def read_rows(handle, left, top, width, bottom):
    # Use the same row reader as 1.7.0. Never request the entire viewport
    # in one CHAR_INFO buffer. A failed read never authorizes a keypress.
    buf = ct.create_unicode_buffer(width + 2)
    count = w.DWORD()

    def read(y, offset=0):
        checked("read", kernel.ReadConsoleOutputCharacterW, handle, buf, width - offset,
                Coord(left + offset, y), ct.byref(count))
        return buf[:count.value].rstrip()

    rows = [read(y) for y in range(top, bottom + 1)]
    # ReadConsoleOutputCharacterW can collapse wide cells. Anchor the
    # divider on a physical column, then re-read only from that column on
    # rows where a wide title has shortened the prefix.
    sample = [row for row in rows[-8:] if row.strip()]
    if len(sample) < 3 or not all(any(c in DIVIDERS for c in row) for row in sample):
        return rows
    candidates = set()
    for row in sample:
        offset = 0
        for i, c in enumerate(row):
            if c in DIVIDERS:
                candidates.update(col for col in (i, offset) if 8 <= col < width)
                break
            offset += 2 if unicodedata.east_asian_width(c) in ("W", "F") else 1
    for col in sorted(candidates, reverse=True):
        aligned = []
        for i in range(len(rows) - 1, -1, -1):
            row = rows[i]
            if not row and not aligned:
                continue
            if not any(c in DIVIDERS for c in row):
                break
            suffix = read(top + i, col)
            if not suffix or suffix[0] not in DIVIDERS:
                break
            # Retain only the Codex shortcut that says focus can move TO
            # Command Center. Never use a sidebar title as conversation text.
            hint = SIDEBAR_HINT if row[:col].strip() == SIDEBAR_HINT else ""
            aligned.append((i, hint.ljust(col) + suffix))
        if len(aligned) >= len(sample):
            for i, row in aligned:
                rows[i] = row
            break
    return rows


def screen(expected=None):
    # On this console host a read-only handle allows geometry queries but
    # GetConsoleCursorInfo fails with ERROR_ACCESS_DENIED. Keep the focus check.
    handle = w.HANDLE(checked("output", kernel.CreateFileW, "CONOUT$", CONSOLE_ACCESS, 3, None, 3, 0, None))
    try:
        info = ScreenInfo()
        checked("geometry", kernel.GetConsoleScreenBufferInfo, handle, ct.byref(info))
        cursor = CursorInfo()
        try:
            checked("cursor", kernel.GetConsoleCursorInfo, handle, ct.byref(cursor))
        except ConsoleError as exc:
            # Hosts without cursor visibility reporting still supply cursor
            # coordinates. Keep all location, draft and owner checks.
            if exc.code not in (1, 50, 120):  # invalid function, unsupported, not implemented
                raise
            cursor.visible = True
        left, top, right, bottom = info.window
        # The fresh-thread title and directory are at the top of the viewport.
        top = max(top, bottom - 119)
        rows = read_rows(handle, left, top, right - left + 1, bottom)
        after = ScreenInfo()
        checked("geometry", kernel.GetConsoleScreenBufferInfo, handle, ct.byref(after))
        if (info.window[:] != after.window[:] or info.cursor.x != after.cursor.x
                or info.cursor.y != after.cursor.y):
            return -1, [], []
        split = info.cursor.y - top + 1 if top <= info.cursor.y <= bottom else 0
        return composer_frame(info.cursor.x - left, rows[:split], rows[split:], cursor.visible, expected)
    finally:
        kernel.CloseHandle(handle)


def conversation(frame):
    """Remove only a consistent vertical divider, never an arbitrary prompt prefix."""
    x, rows, footer = frame
    lines = rows + footer
    # Unused rows below the footer may not have a divider.
    while len(lines) > len(rows) and not lines[-1].strip():
        lines.pop()
    if len(lines) < 3:
        return frame
    # The Command Center gutter crosses the composer, status and history.
    # Require aligned cells across several rows, not a bar in a message.
    sample = lines[-8:]
    columns = [i for i, c in enumerate(sample[-1]) if c in DIVIDERS and i >= 8
               and all(len(line) > i and line[i] in DIVIDERS for line in sample)]
    if not columns:
        return frame
    if len(columns) != 1:
        return -1, [], []
    col = columns[0]
    # A partial redraw must never splice sidebar text into an error or menu.
    pane = []
    for line in reversed(lines):
        if len(line) <= col or line[col] not in DIVIDERS:
            break
        pane.append(line[col + 1:])
    pane.reverse()
    split = max(0, len(pane) - (len(lines) - len(rows)))
    return x - col - 1, pane[:split], pane[split:]


def new_command_status(x, rows, require_menu=False):
    # Codex draws the highlighted suggestion ABOVE a separate /new input.
    # A suggestion on its own is never a command we can confirm.
    if not rows or rows[-1].strip() != "› /new":
        return NOT_EMPTY
    if x != rows[-1].index("›") + 6:
        return NOT_FOCUSED
    previous = next((line.strip() for line in reversed(rows[-4:-1]) if line.strip()), "")
    if re.match(r"^›\s*/", previous):
        # The help text varies across CLI versions and terminal widths. Match
        # the selected command token, with an independent exact echo above.
        return 0 if re.match(r"^›\s*/new(?=\s|$)", previous) else NOT_EMPTY
    return NOT_FOCUSED if require_menu else 0


def classic_footer(line):
    # The classic quota extension can replace the entire shortcuts row.
    if "? for shortcuts" in line or re.match(r"^\s*(?:→\s*)?[\w.-]+/[\w.-]+", line):
        return True
    return re.match(r"^\s*(?:→\s*)?workbuddy(?:-ai)?\s+(?:.*?\s+)?credits\s+"
                    r"\d+(?:\.\d+)?(?:%|/\d+)(?:\s|$)", line, re.I) is not None


def composer_frame(x, rows, footer, visible, expected=None):
    """Codex may draw a caret while Windows reports its hardware cursor hidden."""
    frame = x, rows, footer
    if visible:
        return frame
    pane_x, pane, status = conversation(frame)
    unfocused = -1, rows, footer
    if not pane or pane_x < 0:
        return unfocused
    # Only after this helper typed something. The slash menu and a filled
    # composer hide the idle sidebar shortcut. Keep the strict idle checks
    # before typing; never use this path to accept an existing draft.
    if expected == "/new" and new_command_status(pane_x, pane, require_menu=True) == 0:
        return frame
    if expected and expected != "/new" and matches_echo(pane, expected):
        return frame
    divider = x - pane_x - 1
    if divider >= 0:
        # Do not accept a stale caret when the user navigates the sidebar.
        bottom = next((line for line in reversed(footer) if line.strip()), "")
        if bottom[:divider].strip() != SIDEBAR_HINT:
            return unfocused
    else:
        # With no sidebar, require Codex's own footer or its /new completion.
        if not any(classic_footer(line) for line in status):
            if pane[-1].strip() != "› /new" or pane_x != pane[-1].index("›") + 6:
                return unfocused
    # Only restore the reported position. composer_status still verifies the
    # exact prompt and column, model, error text or full command before input.
    return frame


def matches_echo(rows, expected):
    start = next((i for i in reversed(range(len(rows))) if rows[i].lstrip().startswith("› ")), None)
    if start is None:
        return False
    rendered = rows[start].lstrip()[2:] + "".join(rows[start + 1:])
    return "".join(rendered.split()) == "".join(expected.split())


def composer_status(frame, model, expected=None, check_error=False):
    x, rows, footer = conversation(frame)
    # Only a model label at the start of a status row identifies the model.
    # Quota text, shortcuts and directory names may also contain slashes.
    if not rows or any(line.strip() for line in footer[4:]):
        return LAYOUT
    if x < 0:
        return NOT_FOCUSED
    for line in footer:
        label = re.match(r"^\s*(?:→\s*)?([\w.-]+(?:/[\w.-]+)+)(?=\s|$)", line)
        if label and label[1] != model and not re.fullmatch(r"\d+/\d+", label[1]):
            # quota_line can report a background memory job in the same
            # session. Only ignore its distinctive credits meter, never a
            # separate model label. readHandoff already checked turn.model.
            meter = line[label.end():].strip()
            if (meter.startswith(label[1].split("/", 1)[0] + " ")
                    and re.search(r"\bCredits\s+\d+(?:\.\d+)?%\s+Extra credits\s+\d+(?:\.\d+)?%", meter, re.I)):
                continue
            return WRONG_MODEL
    if expected is None:
        prompt = rows[-1]
        if prompt.strip() != "› Ask Codex to do anything":
            return NOT_EMPTY
        if x != prompt.index("›") + 2:
            return NOT_FOCUSED
        if check_error:
            # A short turn is top-aligned even on a tall terminal. Skip only
            # blank padding between the transcript and the composer.
            end = len(rows) - 1
            while end and not rows[end - 1].strip():
                end -= 1
            history = "".join("".join(rows[max(0, end - 18):end]).split()).replace("，", ",").upper()
            if not any(error in history for error in (
                "本会话累计调用已达100次上限,请新开会话继续",
                "当前会话已达100轮上限,请新开会话继续",
                "当前会话上下文已接近250K上限,请直接新开一个会话继续",
            )):
                return NO_LIMIT
        return 0
    if expected == "/new":
        return new_command_status(x, rows)
    return 0 if matches_echo(rows, expected) else NOT_EMPTY


def composer_matches(frame, model, expected=None, check_error=False):
    return composer_status(frame, model, expected, check_error) == 0


def composer(pid, model, expected=None):
    return attached(pid) and composer_matches(screen(expected), model, expected)


def current_worktree_selected(frame):
    """Only confirm the specific /new picker with the current directory highlighted."""
    x, rows, footer = conversation(frame)
    if frame[0] >= 0 and x < 0:
        return False
    lines = [" ".join(row.split()) for row in (rows + footer)[-14:] if row.strip()]
    if len(lines) < 4 or not re.fullmatch(r"enter\s*select\s*[·•]?\s*esc\s*back", lines[-1], re.I):
        return False
    question = "Where should the new conversation run?"
    if question not in lines:
        return False
    choices = lines[lines.index(question) + 1:-1]
    return (
        len(choices) >= 2
        and re.match(r"^›\s*1\.\s*Use current Git worktree(?: |$)", choices[0]) is not None
        and any(line.startswith("2. Create new Git worktree") for line in choices[1:])
    )


def rollout_version(rollout):
    # Windows can defer updating the write time until a writer closes.
    info = rollout.stat()
    return info.st_size, info.st_mtime_ns


def wait_for_composer(pid, model, rollout, version):
    # A background terminal can lag behind the completed Codex log entry.
    # Recheck the same error without submitting any message or retrying the API.
    deadline = time.monotonic() + 30
    previous = None
    reason = LAYOUT
    while time.monotonic() < deadline:
        if not attached(pid):
            return UNAVAILABLE
        if rollout_version(rollout) != version:
            return CHANGED
        frame = screen()
        status = composer_status(frame, model, check_error=True)
        if status == 0 and previous == frame[0]:
            return 0
        previous = frame[0] if status == 0 else None
        reason = status or LAYOUT
        time.sleep(0.2)
    return reason


def other_writers(pid, locks, sid):
    # Command Center may keep multiple thread writers in one CLI process.
    return {p.stem for p in locks.glob("*.lock")
            if p.stem != sid and UUID.fullmatch(p.stem) and codex_owner(p) == pid}


def shared_process(pid, locks, sid):
    return bool(other_writers(pid, locks, sid))


def target_status(frame, model, shared, timed_out):
    status = composer_status(frame, model, check_error=True)
    if status == 0:
        # The visible thread can change between /new and the first message.
        # A matching progress line does not bind console input to a thread.
        return BACKGROUND if shared else 0
    if not timed_out or status not in (NO_LIMIT, WRONG_MODEL):
        return status
    # Do not type into the visible conversation. Only an empty, idle pane
    # qualifies; a draft or focus in the sidebar stays pending.
    x, rows, _ = conversation(frame)
    if not rows or rows[-1].strip() != "› Ask Codex to do anything":
        return NOT_EMPTY
    if x != rows[-1].index("›") + 2:
        return NOT_FOCUSED
    if status == WRONG_MODEL and not shared:
        return WRONG_MODEL
    return BACKGROUND


def prepare_handoff(pid, locks, model, rollout, version, brief, current):
    reason = wait_for_composer(pid, model, rollout, version)
    if reason not in (0, NO_LIMIT, WRONG_MODEL):
        return reason
    shared = shared_process(pid, locks, brief["source"])
    if not current():
        return CHANGED
    status = target_status(screen(), model, shared, reason != 0)
    if status == BACKGROUND:
        time.sleep(0.2)
        if not current():
            return CHANGED
        if target_status(screen(), model, shared, reason != 0) != BACKGROUND:
            return LAYOUT
    return status


def send(pid, text):
    # The attached console handles the input even when another tab has focus.
    handle = w.HANDLE(checked("input", kernel.CreateFileW, "CONIN$", CONSOLE_ACCESS, 3, None, 3, 0, None))
    try:
        events = []
        for char in text:
            code = 13 if char == "\r" else 0xE7
            events.extend(Key(1, down, 1, code, 0, char, 0) for down in (True, False))
        records = (Key * len(events))(*events)
        written = w.DWORD()
        if not attached(pid):
            raise RuntimeError("codex-closed")
        checked("write", kernel.WriteConsoleInputW, handle, records, len(events), ct.byref(written))
        if written.value != len(events):
            raise RuntimeError("short-input")
    finally:
        kernel.CloseHandle(handle)


def wait_for(check, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    return None


def welcome_page(frame, cwd):
    """Recognize the blank Codex welcome page in the exact source directory."""
    if not cwd:
        return False
    _, rows, _ = conversation(frame)
    header = []
    for index, row in enumerate(rows):
        line = row.strip()
        if line.startswith("› "):
            if any(other.lstrip().startswith("› ") for other in rows[index + 1:]):
                return False
            break
        if line and not re.fullmatch(r"[\s\u2800-\u28ff·.]+", line):
            header.append(line)
    else:
        return False
    return (len(header) == 3 and re.fullmatch(r">_ OpenAI Codex \(v[\d.]+\)", header[0]) is not None
            and Path(header[1]).expanduser() == Path(cwd) and header[2].startswith("permissions: "))


def input_status(pid, locks, lock, model, current, expected=None, replacement=None):
    if not attached(pid) or codex_owner(lock) != pid:
        return NEW_THREAD_ACTIVE
    others = other_writers(pid, locks, lock.stem)
    if not current():
        return NEW_THREAD_ACTIVE
    frame = screen(expected)
    # Only after our own /new can the verified outgoing thread still be open.
    # Require the same evidence both before pasting and before pressing Enter.
    if others and not (replacement and others == {replacement["source"]}
                       and welcome_page(frame, replacement.get("cwd"))):
        return NEW_WRITER_TIMEOUT
    return 0 if composer_matches(frame, model, expected) else NEW_COMPOSER_TIMEOUT


def submit(pid, locks, lock, model, text, current=lambda: True, *, replacement=None):
    def ready(expected=None):
        return input_status(pid, locks, lock, model, current, expected, replacement) == 0

    if not ready():
        return False
    send(pid, text)
    if not wait_for(lambda: composer(pid, model, text), 6):
        return False
    # Let Codex finish detecting a paste before sending Enter.
    time.sleep(0.25)
    if not ready(text):
        return False
    send(pid, "\r")
    return True


def branch_state(file, sid, model, question):
    """Read only the fresh thread. Never treat a tool return as a finished turn."""
    asked = False
    turn_id = None
    complete = False
    with file.open("rb") as stream:
        for line in stream:
            if not line.endswith(b"\n"):
                return "waiting"
            event = json.loads(line)
            data = event.get("payload") or {}
            kind = data.get("type")
            if event["type"] == "session_meta":
                if data.get("id") != sid or data.get("originator") != "codex-tui":
                    return "stop"
            elif event["type"] == "turn_context" and data.get("model") != model:
                return "stop"
            elif event["type"] == "event_msg":
                if kind == "turn_aborted" or (kind == "task_started" and turn_id):
                    return "stop"
                if kind == "task_started":
                    turn_id = data.get("turn_id")
                if kind == "task_complete":
                    if not asked or not turn_id or turn_id != data.get("turn_id") or data.get("error"):
                        return "stop"
                    complete = True
            elif event["type"] == "response_item" and kind == "message" and data.get("role") == "user":
                parts = [part.get("text", "").strip() for part in data.get("content", [])]
                text = "\n".join(part for part in parts if not re.match(
                    r"^(?:# AGENTS\.md instructions(?: for |\s*<INSTRUCTIONS>)|<environment_context>)", part
                )).strip()
                if not text and not any(part.get("type") == "input_image" for part in data.get("content", [])):
                    continue
                if asked or text != question:
                    return "stop"
                asked = True
    return "ready" if complete else "waiting"


def queued_handoff(pid, lock, model, question, prompt):
    sid = lock.stem
    created = datetime.fromtimestamp(int(sid.replace("-", "")[:12], 16) / 1000)
    folder = lock.parent.parent / "sessions" / created.strftime("%Y/%m/%d")
    file = None
    version = None
    state = "waiting"
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline and attached(pid) and lock.is_file():
        if file is None:
            file = next(folder.glob("rollout-*-" + sid + ".jsonl"), None)
        if file is not None:
            info = file.stat()
            changed = (info.st_size, info.st_mtime_ns)
            if version != changed:
                version = changed
                state = branch_state(file, sid, model, question)
            if state == "stop":
                return BUSY
            if state == "ready" and composer(pid, model):
                def current():
                    return branch_state(file, sid, model, question) == "ready"

                return 0 if submit(pid, lock.parent, lock, model, prompt, current) else BUSY
        time.sleep(0.2)
    return BUSY


def unstarted(lock):
    """An empty composer also appears after a user has already sent a message."""
    for file in rollout_paths(lock.parent.parent, lock.stem):
        # 0.180 creates the file on the first turn. Allow clients that write
        # the session header earlier, but never a partial record or a turn.
        with file.open("rb") as stream:
            for line in stream:
                if not line.endswith(b"\n"):
                    return False
                try:
                    if json.loads(line).get("type") != "session_meta":
                        return False
                except (ValueError, AttributeError):
                    return False
    return True


def wait_for_replacement(pid, locks, lock, model, replacement=None):
    # Codex 0.180 can keep the outgoing writer for 60 s after /new. If the
    # welcome page cannot be verified, wait for the old writer to close.
    deadline = time.monotonic() + 90
    reason = NEW_COMPOSER_TIMEOUT
    while time.monotonic() < deadline:
        status = input_status(pid, locks, lock, model, lambda: unstarted(lock), replacement=replacement)
        if status in (NEW_THREAD_ACTIVE, 0):
            return status
        reason = status
        time.sleep(0.5)
    return reason


def finish_replacement(pid, locks, new_lock, model, prompt, question, marker=None, resume="", brief=None):
    # A host restart can kill the helper during the minute-long wait. Only
    # record the already identified writer. Never persist the prompt or keys.
    if marker:
        if resume:
            if marker.read_text(encoding="utf-8") != resume:
                return NEW_THREAD_ACTIVE
        else:
            owner = (marker.parent / marker.name.split(".")[0] / "launch.lock").read_text(encoding="utf-8")
            resume = json.dumps(dict(target=new_lock.stem, pid=pid, model=model, owner=owner,
                                     provider=os.environ["PIRTEN_GUARD_PROVIDER"],
                                     askBranch=bool(question), created=int(time.time() * 1000)))
            marker.write_text(resume, encoding="utf-8")
    # The optional branch query needs an exclusive writer for its second turn.
    replacement = None if question else brief
    reason = wait_for_replacement(pid, locks, new_lock, model, replacement)
    if marker:
        # Two workers may overlap during a hot reload. Only the one that
        # removes the original marker may proceed, even if the other dies.
        try:
            if marker.read_text(encoding="utf-8") != resume:
                return NEW_THREAD_ACTIVE
            marker.unlink()
        except FileNotFoundError:
            return NEW_THREAD_ACTIVE
    if reason:
        return reason
    if not submit(pid, locks, new_lock, model, question or prompt, lambda: unstarted(new_lock),
                  replacement=replacement):
        return HANDOFF_UNCONFIRMED
    if not question:
        return 0
    return queued_handoff(pid, new_lock, model, question, prompt)


def switch(pid, locks, model, prompt, still_current=lambda: True, *, question=None, brief=None, marker=None):
    before = set(locks.glob("*.lock"))
    if not still_current():
        return CHANGED
    # Resolving the writer can take time. The user may have focused the
    # sidebar or started a draft since the last stable frame.
    shared = brief is not None and shared_process(pid, locks, brief["source"])
    if brief is not None and not still_current():
        return CHANGED
    status = target_status(screen(), model, shared, False)
    if status:
        return status
    send(pid, "/new")
    if not wait_for(lambda: composer(pid, model, "/new"), 5):
        return NEW_ECHO_TIMEOUT
    if brief is not None and shared_process(pid, locks, brief["source"]):
        return NEW_ECHO_CHANGED
    if not still_current() or not composer(pid, model, "/new"):
        return NEW_ECHO_CHANGED
    send(pid, "\r")
    confirmed = False

    def new_thread():
        nonlocal confirmed
        if not attached(pid):
            return None
        created = set(locks.glob("*.lock")) - before
        owned = [p for p in created if UUID.fullmatch(p.stem) and codex_owner(p) == pid]
        if owned:
            return owned[0] if len(owned) == 1 else None
        if not confirmed and current_worktree_selected(screen()):
            time.sleep(0.15)
            if brief is not None and shared_process(pid, locks, brief["source"]):
                return None
            if attached(pid) and current_worktree_selected(screen()):
                send(pid, "\r")
                confirmed = True
        return None

    new_lock = wait_for(new_thread, 20)
    if not new_lock:
        return NEW_THREAD_TIMEOUT
    return finish_replacement(pid, locks, new_lock, model, prompt, question, marker, brief=brief)


def new_tab(command, locks, model, question, prompt):
    # Windows Terminal starts this helper in its new console. Codex inherits it.
    # The CLI may run via node, so bind to the writer in this console only.
    before = set(locks.glob("*.lock"))
    child = subprocess.Popen([*command, question])

    try:
        deadline = time.monotonic() + 30
        while child.poll() is None and time.monotonic() < deadline:
            created = set(locks.glob("*.lock")) - before
            targets = []
            for lock in created:
                if UUID.fullmatch(lock.stem):
                    pid = codex_owner(lock)
                    if pid and attached(pid):
                        targets.append((pid, lock))
            if targets:
                if len(targets) == 1:
                    pid, lock = targets[0]
                    queued_handoff(pid, lock, model, question, prompt)
                break
            time.sleep(0.2)
    except (OSError, ValueError, KeyboardInterrupt):
        # Leave the interactive Codex process in control if the queue was cancelled.
        pass
    while child.poll() is None:
        try:
            child.wait()
        except KeyboardInterrupt:
            continue
    return child.returncode


def rollout_paths(home, sid):
    created = datetime.fromtimestamp(int(sid.replace("-", "")[:12], 16) / 1000)
    folder = home / "sessions" / created.strftime("%Y/%m/%d")
    return folder.glob("rollout-*-" + sid + ".jsonl")


def source_rollout(home, sid):
    """Locate the writer locally without publishing the raw log path in brief.json."""
    if not UUID.fullmatch(sid):
        return None
    paths = list(rollout_paths(home, sid))
    return paths[0] if len(paths) == 1 else None


def main(saved, model, prompt, question=None, command=()):
    sid = saved.parent.name
    if not UUID.fullmatch(sid) or saved.name != "brief.json" or saved.parents[1].name != "pirten-handoff":
        return BUSY
    if not prompt.startswith("【Pirten 自动接续 " + sid + "】") or any(c in prompt for c in "\r\n\x00"):
        return BUSY
    if question is not None and question != "查询当前git分支":
        return BUSY
    brief = json.loads(saved.read_text(encoding="utf-8"))
    if brief["source"] != sid:
        return BUSY
    locks = saved.parents[2] / "thread-writer-locks"
    if command:
        return new_tab(command, locks, model, question, prompt)
    rollout = source_rollout(saved.parents[2], sid)
    if not rollout:
        return UNAVAILABLE
    version = rollout_version(rollout)
    if brief.get("sourceBytes", version[0]) != version[0]:
        return CHANGED
    marker = saved.parents[1] / (sid + ".waiting.json")
    resume = os.environ.get("PIRTEN_GUARD_RESUME")
    if resume:
        pending = json.loads(resume)
        target = pending["target"]
        if (not UUID.fullmatch(target) or target == sid or pending["model"] != model
                or pending["provider"] != os.environ.get("PIRTEN_GUARD_PROVIDER")
                or not 0 <= time.time() * 1000 - pending["created"] <= 180000
                or saved.with_name("launch.lock").read_text(encoding="utf-8") != pending["owner"]):
            return NEW_THREAD_ACTIVE
        pid = pending["pid"]
        new_lock = locks / (target + ".lock")
        if codex_owner(new_lock) != pid or not unstarted(new_lock):
            return NEW_THREAD_ACTIVE
    else:
        pid = codex_owner(rollout)
        if not pid or codex_owner(locks / (sid + ".lock")) != pid:
            return UNAVAILABLE
        if not os.environ.get("PIRTEN_GUARD_PROVIDER"):
            marker = None
    kernel.FreeConsole()
    if not kernel.AttachConsole(pid):
        return ATTACH_RETRY
    try:
        if resume:
            return finish_replacement(pid, locks, new_lock, model, prompt, question, marker, resume, brief)

        def still_current():
            return (
                attached(pid)
                and codex_owner(locks / (sid + ".lock")) == pid
                and codex_owner(rollout) == pid
                and rollout_version(rollout) == version
            )

        try:
            reason = prepare_handoff(pid, locks, model, rollout, version, brief, still_current)
        except ConsoleError as exc:
            return io_failure(exc.stage, exc.code, before_input=True)
        if reason:
            return reason
        return switch(pid, locks, model, prompt, still_current, question=question, brief=brief, marker=marker)
    finally:
        kernel.FreeConsole()


if __name__ == "__main__":
    question = sys.argv[4] if len(sys.argv) > 4 else None
    try:
        status = main(Path(sys.argv[1]), sys.argv[2], sys.argv[3], question, sys.argv[5:])
    except ConsoleError as exc:
        status = io_failure(exc.stage, exc.code)
    except OSError as exc:
        status = io_failure("file", getattr(exc, "winerror", None) or 0)
    sys.exit(status)
