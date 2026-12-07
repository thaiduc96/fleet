"""Live terminals: a session's screen streamed to the dashboard, keys typed there passed on."""

import asyncio
import json
import os
import threading
from collections.abc import AsyncIterator, Callable, Iterator

import httpx
import pytest
from fastapi.testclient import TestClient

from fleetd.attach import Attacher, AttachError
from fleetd.config import Peer
from fleetd.models import TerminalSize
from fleetd.terminal import Terminals
from tests.conftest import AUTH, TOKEN, agent
from tests.test_attach import IDLE_AUTO, FakeTty

MakeClient = Callable[..., TestClient]
WRITE = {**AUTH, "X-Fleet-Request": "1"}
WORK = Peer(name="work", url="https://work.ts.net", label="💼 Công ty")
SIZE = TerminalSize(cols=120, rows=40)
TERM_ID = "T3rm1nal-id_0123"
OTHER_ID = "0ther-terminal-id"


class FakePty:
    """The attach client's pty: one scripted chunk per read, recorded writes and sizes.

    A pipe stands in for the pty's fd, so the event loop really watches it.
    """

    def __init__(self, *chunks: bytes) -> None:
        self.fd, self._signal = os.pipe()
        self.script: list[bytes] = []
        self.written: list[bytes] = []
        self.sizes: list[tuple[int, int]] = []
        self.closed = threading.Event()
        for chunk in chunks:
            self.emit(chunk)

    def emit(self, chunk: bytes) -> None:
        """Make `chunk` the next read; b"" means the client exited."""
        self.script.append(chunk)
        os.write(self._signal, b".")

    def read_ready(self) -> bytes:
        os.read(self.fd, 1)
        return self.script.pop(0)

    def write(self, data: bytes) -> None:
        self.written.append(data)

    def resize(self, cols: int, rows: int) -> None:
        self.sizes.append((cols, rows))

    def close(self) -> None:
        os.close(self.fd)
        os.close(self._signal)
        self.closed.set()


class PtyFactory:
    """Opens the given fakes in order and records what was asked for."""

    def __init__(self, *ptys: FakePty) -> None:
        self.ptys = list(ptys)
        self.opened: list[tuple[str, int, int]] = []

    def __call__(self, short_id: str, size: TerminalSize) -> FakePty:
        self.opened.append((short_id, size.cols, size.rows))
        return self.ptys[len(self.opened) - 1]


@pytest.fixture
def ptys() -> Iterator[Callable[..., FakePty]]:
    made: list[FakePty] = []

    def make(*chunks: bytes) -> FakePty:
        made.append(FakePty(*chunks))
        return made[-1]

    yield make
    for p in made:
        if not p.closed.is_set():
            p.close()


def terminals(*ptys: FakePty, limit: int = 8) -> Terminals:
    ids = iter([TERM_ID, OTHER_ID, "third-terminal-id"])
    return Terminals(PtyFactory(*ptys), limit=limit, new_id=lambda: next(ids))


async def collect(events: AsyncIterator[str]) -> list[str]:
    return [e async for e in events]


def drawn(events: list[str]) -> str:
    """Everything the `out` events carried, in order."""
    out = [json.loads(e.split("data: ", 1)[1]) for e in events if e.startswith("event: out")]
    return "".join(o["data"] for o in out)


# ------------------------------------------------------------ the stream
def test_stream_names_the_terminal_then_relays_the_screen_then_the_exit(
        ptys: Callable[..., FakePty]) -> None:
    pty = ptys("╭─ Claude Code".encode(), b"")
    terms = terminals(pty)
    term = terms.open("558c6df2", "558c6df2", SIZE)

    events = asyncio.run(collect(terms.stream(term)))

    assert events == [
        f'event: ready\ndata: {{"term": "{TERM_ID}"}}\n\n',
        'event: out\ndata: {"data": "╭─ Claude Code"}\n\n',
        "event: exit\ndata: {}\n\n",
    ]


def test_a_character_split_between_two_reads_arrives_whole(ptys: Callable[..., FakePty]) -> None:
    pty = ptys(b"Ti\xe1\xba", b"\xbfng Vi\xe1\xbb\x87t", b"")
    terms = terminals(pty)
    term = terms.open("558c6df2", "558c6df2", SIZE)

    events = asyncio.run(collect(terms.stream(term)))

    assert drawn(events) == "Tiếng Việt"


def test_escape_sequences_are_relayed_untouched(ptys: Callable[..., FakePty]) -> None:
    pty = ptys(b"\x1b[?1049h\x1b[2J\x1b[38;2;215;119;87m\xe2\x8f\xba\x1b[0m\r\n", b"")
    terms = terminals(pty)
    term = terms.open("558c6df2", "558c6df2", SIZE)

    events = asyncio.run(collect(terms.stream(term)))

    assert drawn(events) == "\x1b[?1049h\x1b[2J\x1b[38;2;215;119;87m⏺\x1b[0m\r\n"


def test_a_quiet_session_gets_keepalives(ptys: Callable[..., FakePty]) -> None:
    terms = terminals(ptys())
    term = terms.open("558c6df2", "558c6df2", SIZE)

    async def first_two() -> list[str]:
        stream = terms.stream(term, keepalive=0)
        events = [await anext(stream), await anext(stream)]
        await stream.aclose()
        return events

    events = asyncio.run(first_two())

    assert events[1] == ": keepalive\n\n"


def test_the_session_exiting_closes_the_attach(ptys: Callable[..., FakePty]) -> None:
    pty = ptys(b"")
    terms = terminals(pty)
    term = terms.open("558c6df2", "558c6df2", SIZE)

    asyncio.run(collect(terms.stream(term)))

    assert pty.closed.wait(5)


def test_a_viewer_leaving_closes_the_attach_and_its_input(ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    terms = terminals(pty)
    term = terms.open("558c6df2", "558c6df2", SIZE)

    async def leave_after_ready() -> None:
        stream = terms.stream(term)
        await anext(stream)
        await stream.aclose()

    asyncio.run(leave_after_ready())

    assert pty.closed.wait(5)
    with pytest.raises(AttachError) as e:
        terms.get("558c6df2", TERM_ID)
    assert e.value.status == 404


# ------------------------------------------------------------ keys and size
def test_keys_reach_the_session_unchanged(ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    term = terminals(pty).open("558c6df2", "558c6df2", SIZE)

    term.type_keys("\x1b[Z!git status\r\x03\x1b")

    assert pty.written == [b"\x1b[Z!git status\r\x03\x1b"]


def test_ctrl_z_is_dropped_because_no_shell_would_resume_the_attach(ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    term = terminals(pty).open("558c6df2", "558c6df2", SIZE)

    term.type_keys("a\x1ab")

    assert pty.written == [b"ab"]


def test_ctrl_z_alone_writes_nothing(ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    term = terminals(pty).open("558c6df2", "558c6df2", SIZE)

    term.type_keys("\x1a")

    assert pty.written == []


def test_resize_redraws_at_the_new_size(ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    term = terminals(pty).open("558c6df2", "558c6df2", SIZE)

    term.resize(TerminalSize(cols=80, rows=24))

    assert pty.sizes == [(80, 24)]


def test_refit_redraws_each_live_terminal_of_the_session_at_its_own_size(
        ptys: Callable[..., FakePty]) -> None:
    desk, phone, other = ptys(), ptys(), ptys()
    terms = terminals(desk, phone, other)
    terms.open("558c6df2", "558c6df2", SIZE)
    terms.open("558c6df2", "558c6df2", TerminalSize(cols=56, rows=30))
    terms.open("b2", "b2", SIZE)

    terms.refit("558c6df2")

    assert (desk.sizes, phone.sizes, other.sizes) == ([(120, 40)], [(56, 30)], [])


def test_opening_past_the_limit_is_refused(ptys: Callable[..., FakePty]) -> None:
    terms = terminals(ptys(), ptys(), limit=1)
    terms.open("558c6df2", "558c6df2", SIZE)

    with pytest.raises(AttachError) as e:
        terms.open("b2", "b2", SIZE)

    assert e.value.status == 429


def test_a_terminal_answers_only_to_the_session_it_was_opened_for(ptys: Callable[..., FakePty]) -> None:
    terms = terminals(ptys())
    terms.open("558c6df2", "558c6df2", SIZE)

    with pytest.raises(AttachError) as e:
        terms.get("b2", TERM_ID)

    assert e.value.status == 404


# ------------------------------------------------------------ HTTP, this machine
def test_terminal_route_streams_a_live_background_session(
        make_client: MakeClient, ptys: Callable[..., FakePty]) -> None:
    factory = PtyFactory(ptys(b"hello", b""))
    c = make_client(terminals=Terminals(factory, new_id=lambda: TERM_ID))

    r = c.get("/api/m/home/sessions/558c6df2/terminal?cols=100&rows=30", headers=AUTH)

    assert (r.status_code, r.headers["content-type"], factory.opened) == (
        200, "text/event-stream; charset=utf-8", [("558c6df2", 100, 30)])
    assert r.text == (f'event: ready\ndata: {{"term": "{TERM_ID}"}}\n\n'
                      'event: out\ndata: {"data": "hello"}\n\n'
                      "event: exit\ndata: {}\n\n")


@pytest.mark.parametrize(("entry", "why"), [
    (agent(pid=None), "không chạy"),
    (agent(kind="interactive"), "terminal"),
])
def test_terminal_needs_a_running_background_session(
        make_client: MakeClient, ptys: Callable[..., FakePty], entry: dict[str, object], why: str) -> None:
    factory = PtyFactory(ptys())
    c = make_client(terminals=Terminals(factory), agents=[entry])

    r = c.get("/api/sessions/558c6df2/terminal?cols=100&rows=30", headers=AUTH)

    assert (r.status_code, why in r.json()["detail"], factory.opened) == (409, True, [])


@pytest.mark.parametrize("query", ["cols=19&rows=30", "cols=100&rows=201", "cols=100"])
def test_terminal_size_outside_the_limits_is_rejected(make_client: MakeClient, query: str) -> None:
    c = make_client()

    r = c.get(f"/api/sessions/558c6df2/terminal?{query}", headers=AUTH)

    assert r.status_code == 422


def test_terminal_needs_the_token(make_client: MakeClient) -> None:
    c = make_client()

    r = c.get("/api/sessions/558c6df2/terminal?cols=100&rows=30")

    assert r.status_code == 401


def test_keys_posted_to_an_open_terminal_reach_the_session(
        make_client: MakeClient, ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    terms = terminals(pty)
    terms.open("558c6df2", "558c6df2", SIZE)
    c = make_client(terminals=terms)

    r = c.post(f"/api/m/home/sessions/558c6df2/terminal/{TERM_ID}", headers=WRITE,
               json={"input": {"action": "keys", "data": "\x1b[Z"}})

    assert (r.status_code, pty.written) == (200, [b"\x1b[Z"])


def test_resize_posted_to_an_open_terminal_redraws_it(
        make_client: MakeClient, ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    terms = terminals(pty)
    terms.open("558c6df2", "558c6df2", SIZE)
    c = make_client(terminals=terms)

    r = c.post(f"/api/sessions/558c6df2/terminal/{TERM_ID}", headers=WRITE,
               json={"input": {"action": "resize", "cols": 56, "rows": 30}})

    assert (r.status_code, pty.sizes) == (200, [(56, 30)])


def test_terminal_input_needs_the_csrf_header(make_client: MakeClient, ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    terms = terminals(pty)
    terms.open("558c6df2", "558c6df2", SIZE)
    c = make_client(terminals=terms)

    r = c.post(f"/api/sessions/558c6df2/terminal/{TERM_ID}", headers=AUTH,
               json={"input": {"action": "keys", "data": "x"}})

    assert (r.status_code, pty.written) == (403, [])


def test_input_for_a_terminal_that_is_not_open_is_refused(make_client: MakeClient) -> None:
    c = make_client()

    r = c.post(f"/api/sessions/558c6df2/terminal/{TERM_ID}", headers=WRITE,
               json={"input": {"action": "keys", "data": "x"}})

    assert r.status_code == 404


@pytest.mark.parametrize("term_id", ["short", "has.dots.in.it.0123", "a" * 65])
def test_a_malformed_terminal_id_is_rejected(make_client: MakeClient, term_id: str) -> None:
    c = make_client()

    r = c.post(f"/api/m/work/sessions/558c6df2/terminal/{term_id}", headers=WRITE,
               json={"input": {"action": "keys", "data": "x"}})

    assert r.status_code == 422


@pytest.mark.parametrize("payload", [
    {"action": "keys", "data": ""},
    {"action": "resize", "cols": 401, "rows": 30},
    {"action": "paste", "data": "x"},
])
def test_terminal_input_outside_the_allowed_shapes_is_rejected(
        make_client: MakeClient, ptys: Callable[..., FakePty], payload: dict[str, object]) -> None:
    pty = ptys()
    terms = terminals(pty)
    terms.open("558c6df2", "558c6df2", SIZE)
    c = make_client(terminals=terms)

    r = c.post(f"/api/sessions/558c6df2/terminal/{TERM_ID}", headers=WRITE, json={"input": payload})

    assert (r.status_code, pty.written, pty.sizes) == (422, [], [])


def test_a_one_shot_screen_read_gives_live_terminals_their_size_back(
        make_client: MakeClient, ptys: Callable[..., FakePty]) -> None:
    pty = ptys()
    terms = terminals(pty)
    terms.open("558c6df2", "558c6df2", SIZE)
    c = make_client(terminals=terms, attacher=Attacher(lambda short_id: FakeTty(IDLE_AUTO)))

    c.get("/api/sessions/558c6df2/screen", headers=AUTH)

    assert pty.sizes == [(120, 40)]


# ------------------------------------------------------------ HTTP, through this machine to a peer
PEER_STREAM = f'event: ready\ndata: {{"term": "{TERM_ID}"}}\n\nevent: exit\ndata: {{}}\n\n'


def test_terminal_on_a_peer_is_streamed_through(make_client: MakeClient) -> None:
    seen: list[tuple[str, str, str | None]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append((req.url.path, req.url.query.decode(), req.headers.get("authorization")))
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=PEER_STREAM)

    c = make_client(peers=(WORK,), peer_handler=handler)

    r = c.get("/api/m/work/sessions/w1/terminal?cols=100&rows=30", headers=AUTH)

    assert (r.status_code, r.text) == (200, PEER_STREAM)
    assert seen == [("/api/sessions/w1/terminal", "cols=100&rows=30", f"Bearer {TOKEN}")]


def test_a_peer_refusing_the_terminal_passes_its_reason_on(make_client: MakeClient) -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(409, json={"detail": "Session không chạy. Gửi tin nhắn để mở lại nó."})

    c = make_client(peers=(WORK,), peer_handler=handler)

    r = c.get("/api/m/work/sessions/w1/terminal?cols=100&rows=30", headers=AUTH)

    assert (r.status_code, r.json()["detail"]) == (409, "Session không chạy. Gửi tin nhắn để mở lại nó.")


def test_a_peer_on_an_older_fleet_is_named_as_such(make_client: MakeClient) -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(404, json={"detail": "Not Found"})

    c = make_client(peers=(WORK,), peer_handler=handler)

    r = c.get("/api/m/work/sessions/w1/terminal?cols=100&rows=30", headers=AUTH)

    assert (r.status_code, "Fleet bản cũ" in r.json()["detail"]) == (404, True)


def test_terminal_input_on_a_peer_is_forwarded(make_client: MakeClient) -> None:
    seen: list[tuple[str, str, str | None, object]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append((req.method, req.url.path, req.headers.get("x-fleet-request"), json.loads(req.content)))
        return httpx.Response(200, json={"ok": True, "id": "w1", "action": "keys", "output": ""})

    c = make_client(peers=(WORK,), peer_handler=handler)

    c.post(f"/api/m/work/sessions/w1/terminal/{TERM_ID}", headers=WRITE,
           json={"input": {"action": "keys", "data": "\r"}})

    assert seen == [("POST", f"/api/sessions/w1/terminal/{TERM_ID}", "1",
                     {"input": {"action": "keys", "data": "\r"}})]
