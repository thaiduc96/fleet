"""Live terminals: `claude attach` kept open while the dashboard shows a session, like an iTerm tab.

fleetd.attach answers one menu at a time: attach, read the screen, press a key,
detach, which takes seconds per action. Here the attach stays open for as long as
someone looks at the session's Terminal tab. Everything Claude Code draws is
streamed to the browser (xterm.js) as server-sent events, and every key typed
there is written to the session unchanged.

Every key is passed on, including `!` shell commands, Ctrl+C and Shift+Tab into any
mode the session offers: the owner chose a terminal that behaves like iTerm, and
whoever holds the fleet token can already approve any action. The one key dropped
is Ctrl+Z: `claude attach` would suspend itself for a shell that is not there, and
the terminal would freeze.

A background session has one screen size, shared by all its clients: the last one
to attach or resize sets it (as in tmux). So a viewer takes its size back when it
gets focus, and fleetd refits the live terminals after each one-shot attach.
"""

from __future__ import annotations

import asyncio
import codecs
import json
import logging
import secrets
import threading
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Protocol

from fleetd.attach import AttachError, AttachProcess
from fleetd.models import TerminalSize

log = logging.getLogger(__name__)

MAX_TERMINALS = 8      # open at once on this machine, every viewer together
KEEPALIVE_SEC = 15.0   # a comment this often keeps proxies streaming and notices a viewer that left
SUSPEND_KEY = "\x1a"   # Ctrl+Z
TERM_ENV = {"TERM": "xterm-256color", "COLORTERM": "truecolor"}  # what xterm.js renders


class Pty(Protocol):
    """The attach client's pseudo-terminal (fleetd.attach.AttachProcess)."""

    fd: int

    def read_ready(self) -> bytes:
        """One read once `fd` is readable; b"" once the client exited."""

    def write(self, data: bytes) -> None: ...

    def resize(self, cols: int, rows: int) -> None: ...

    def close(self) -> None:
        """Stop the client and close `fd`; may block for a moment."""


OpenPty = Callable[[str, TerminalSize], Pty]


@dataclass
class LiveTerminal:
    id: str
    ident: str  # the session as the dashboard named it when opening this terminal
    short_id: str
    size: TerminalSize
    pty: Pty
    write_lock: threading.Lock = field(default_factory=threading.Lock)
    reader: asyncio.AbstractEventLoop | None = None  # the event loop watching `pty.fd`, once streaming

    def type_keys(self, keys: str) -> None:
        data = keys.replace(SUSPEND_KEY, "")
        if not data:
            return
        with self.write_lock:  # two requests in flight must not interleave their bytes
            self.pty.write(data.encode())

    def resize(self, size: TerminalSize) -> None:
        self.size = size
        self.pty.resize(size.cols, size.rows)

    def refit(self) -> None:
        self.pty.resize(self.size.cols, self.size.rows)


def sse(event: str, payload: dict[str, str]) -> str:
    # json.dumps escapes newlines and control characters, so `data` stays one line.
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _take_queued(first: bytes, chunks: asyncio.Queue[bytes]) -> tuple[bytes, bool]:
    """`first` plus everything already queued, as one event; True once the client exited (b"")."""
    parts = [first]
    while parts[-1] and not chunks.empty():
        parts.append(chunks.get_nowait())
    return b"".join(parts), not parts[-1]


class Terminals:
    """The live terminals open on this machine, by id."""

    def __init__(self, open_pty: OpenPty, limit: int = MAX_TERMINALS,
                 new_id: Callable[[], str] = lambda: secrets.token_urlsafe(16)) -> None:
        self.open_pty = open_pty
        self.limit = limit
        self.new_id = new_id
        self._open: dict[str, LiveTerminal] = {}
        self._guard = threading.Lock()

    @classmethod
    def for_cli(cls, claude_bin: str) -> Terminals:
        return cls(lambda short_id, size: AttachProcess(claude_bin, short_id, size.cols, size.rows, TERM_ENV))

    def open(self, ident: str, short_id: str, size: TerminalSize) -> LiveTerminal:
        with self._guard:
            if len(self._open) >= self.limit:
                raise AttachError(429, f"Máy này đang mở {self.limit} terminal; đóng bớt rồi thử lại.")
            term = LiveTerminal(self.new_id(), ident, short_id, size, self.open_pty(short_id, size))
            self._open[term.id] = term
        log.info("session %s: terminal opened (%dx%d)", short_id, size.cols, size.rows)
        return term

    def get(self, ident: str, term_id: str) -> LiveTerminal:
        term = self._open.get(term_id)
        if term is None or term.ident != ident:
            raise AttachError(404, "Terminal này đã đóng; mở lại tab Terminal.")
        return term

    def release(self, term: LiveTerminal) -> None:
        """Forget `term` and stop its client in the background. Calling it again does nothing.

        Call it on the event loop that streams `term` (it stops watching the fd before the
        fd is closed and its number reused). Never blocks: it runs where the viewer just
        left, which may be a cancelled task.
        """
        with self._guard:
            if self._open.pop(term.id, None) is None:
                return
        if term.reader is not None:
            term.reader.remove_reader(term.pty.fd)
        log.info("session %s: terminal closed", term.short_id)
        threading.Thread(target=term.pty.close, name=f"close-terminal-{term.short_id}", daemon=True).start()

    def refit(self, short_id: str) -> None:
        """Another client attached to `short_id` and resized it: redraw its live terminals at their size."""
        with self._guard:
            terms = [t for t in self._open.values() if t.short_id == short_id]
        for term in terms:
            try:
                term.refit()
            except OSError as e:  # closed meanwhile; its stream is ending anyway
                log.warning("session %s: cannot refit terminal: %s", short_id, e)

    async def stream(self, term: LiveTerminal, keepalive: float = KEEPALIVE_SEC) -> AsyncIterator[str]:
        """Server-sent events: `ready` (the terminal's id, for input), `out` (what the session drew), `exit`.

        Ends, and releases the terminal, when the attach client exits or the viewer goes away.
        """
        loop = asyncio.get_running_loop()
        chunks: asyncio.Queue[bytes] = asyncio.Queue()
        decoder = codecs.getincrementaldecoder("utf-8")("replace")  # a read may end mid-character

        def on_readable() -> None:
            chunk = term.pty.read_ready()
            if not chunk:
                loop.remove_reader(term.pty.fd)  # an ended pty stays readable forever
            chunks.put_nowait(chunk)

        loop.add_reader(term.pty.fd, on_readable)
        term.reader = loop
        try:
            yield sse("ready", {"term": term.id})
            while True:
                try:
                    first = await asyncio.wait_for(chunks.get(), keepalive)
                except TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                data, ended = _take_queued(first, chunks)
                text = decoder.decode(data)
                if text:
                    yield sse("out", {"data": text})
                if ended:
                    yield sse("exit", {})
                    return
        finally:
            self.release(term)
