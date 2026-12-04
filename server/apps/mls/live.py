"""Live updates for open apps: in-process, since the server runs exactly one
uvicorn worker (Dockerfile). A device's open /api/events stream waits on an
asyncio.Event; `notify` sets it from any thread. No database LISTEN, so no
extra connection on the shared Postgres cluster."""

from __future__ import annotations

import asyncio
import threading
from collections import defaultdict

_lock = threading.Lock()
_listeners: dict[str, set[tuple[asyncio.AbstractEventLoop, asyncio.Event]]] = defaultdict(set)


def subscribe(device_id) -> tuple[asyncio.AbstractEventLoop, asyncio.Event]:
    entry = (asyncio.get_running_loop(), asyncio.Event())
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


def notify(device_ids) -> int:
    """Wake every open stream of these devices. Returns how many were open."""
    woken = 0
    with _lock:
        entries = [entry for d in device_ids for entry in _listeners.get(str(d), ())]
    for loop, event in entries:
        try:
            loop.call_soon_threadsafe(event.set)
            woken += 1
        except RuntimeError:  # its loop has closed
            pass
    return woken


def is_listening(device_id) -> bool:
    with _lock:
        return bool(_listeners.get(str(device_id)))
