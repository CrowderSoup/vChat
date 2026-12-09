"""Live updates for open apps: in-process, since the server runs exactly one
uvicorn worker (Dockerfile). A device's open /api/events stream waits on an
asyncio.Event; `notify` and `send` set it from any thread. No database
LISTEN, so no extra connection on the shared Postgres cluster.

Two kinds of news: a bare "wake" (something to sync), and small events with
data (`delivered`, `typing`) that only an open stream ever gets. Nothing
here is stored: a device that isn't listening misses `typing` for good, and
learns about `delivered` on its next sync."""

from __future__ import annotations

import asyncio
import threading
from collections import defaultdict

_lock = threading.Lock()
# Per open stream, at most this many unsent events (a stuck stream can't grow forever).
MAX_QUEUED = 100


class Listener:
    def __init__(self, loop: asyncio.AbstractEventLoop):
        self.loop = loop
        self.event = asyncio.Event()
        self.wake = False
        self.queue: list[tuple[str, dict]] = []

    def take(self) -> tuple[bool, list[tuple[str, dict]]]:
        """What arrived since last time: a wake, and events, in order."""
        with _lock:
            wake, queue = self.wake, self.queue
            self.wake, self.queue = False, []
        return wake, queue

    # An entry still reads as (loop, event), as it used to.
    def __getitem__(self, i):
        return (self.loop, self.event)[i]


_listeners: dict[str, set[Listener]] = defaultdict(set)


def subscribe(device_id) -> Listener:
    entry = Listener(asyncio.get_running_loop())
    with _lock:
        _listeners[str(device_id)].add(entry)
    return entry


def unsubscribe(device_id, entry) -> None:
    with _lock:
        listeners = _listeners.get(str(device_id))
        if listeners is not None:
            listeners.discard(entry)
            if not listeners:
                del _listeners[str(device_id)]


def _set(entries) -> int:
    woken = 0
    for entry in entries:
        try:
            entry.loop.call_soon_threadsafe(entry.event.set)
            woken += 1
        except RuntimeError:  # its loop has closed
            pass
    return woken


def _ids(device_ids) -> list[str]:
    # Materialised before taking the lock: a QuerySet would run its query
    # under it, holding up every other stream.
    return [str(d) for d in device_ids]


def notify(device_ids) -> int:
    """Wake every open stream of these devices. Returns how many were open."""
    ids = _ids(device_ids)
    with _lock:
        entries = [entry for d in ids for entry in _listeners.get(d, ())]
        for entry in entries:
            entry.wake = True
    return _set(entries)


def send(device_ids, name: str, data: dict) -> int:
    """An event with data for every open stream of these devices (and none
    for the rest). Returns how many were open."""
    ids = _ids(device_ids)
    with _lock:
        entries = [entry for d in ids for entry in _listeners.get(d, ())]
        for entry in entries:
            if len(entry.queue) < MAX_QUEUED:
                entry.queue.append((name, data))
    return _set(entries)


def is_listening(device_id) -> bool:
    with _lock:
        return bool(_listeners.get(str(device_id)))


def listening(device_ids) -> list[str]:
    """Which of these devices have a stream open."""
    ids = _ids(device_ids)
    with _lock:
        return [d for d in ids if _listeners.get(d)]
