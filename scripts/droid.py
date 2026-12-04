#!/usr/bin/env python3
"""Drive a test phone over ADB: read the screen, tap by text, type, screenshot.

    scripts/droid.py SERIAL texts              # what's on screen (text and content-desc)
    scripts/droid.py SERIAL tap "Sign in"      # tap the first element whose text contains it
    scripts/droid.py SERIAL type "hello"       # type into the focused field
    scripts/droid.py SERIAL shot out.png       # screenshot
    scripts/droid.py SERIAL wait "Chats" [secs]
"""

import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET


def adb(serial, *args, binary=False):
    out = subprocess.run(["adb", "-s", serial, *args], capture_output=True, timeout=60)
    return out.stdout if binary else out.stdout.decode(errors="replace")


def nodes(serial):
    xml = adb(serial, "exec-out", "uiautomator", "dump", "/dev/tty")
    xml = xml[xml.find("<?xml") : xml.rfind(">") + 1]
    if not xml:
        return []
    found = []
    for node in ET.fromstring(xml).iter("node"):
        label = (node.get("text") or node.get("content-desc") or "").strip()
        bounds = re.findall(r"\d+", node.get("bounds", ""))
        if label and len(bounds) == 4:
            x1, y1, x2, y2 = map(int, bounds)
            found.append((label, (x1 + x2) // 2, (y1 + y2) // 2, node.get("clickable") == "true"))
    return found


def find(serial, text):
    matches = [n for n in nodes(serial) if text.lower() in n[0].lower()]
    matches.sort(key=lambda n: (not n[3], len(n[0])))  # clickable, then shortest label
    return matches[0] if matches else None


def main():
    serial, command, *rest = sys.argv[1:]
    if command == "texts":
        for label, x, y, clickable in nodes(serial):
            print(f"{'*' if clickable else ' '} ({x},{y}) {label}")
    elif command == "tap":
        hit = find(serial, rest[0])
        if not hit:
            sys.exit(f"not on screen: {rest[0]}")
        adb(serial, "shell", "input", "tap", str(hit[1]), str(hit[2]))
        print(f"tapped {hit[0]!r}")
    elif command == "type":
        adb(serial, "shell", "input", "text", rest[0].replace(" ", "%s").replace("'", "\\'"))
    elif command == "wait":
        deadline = time.time() + float(rest[1] if len(rest) > 1 else 30)
        while time.time() < deadline:
            hit = find(serial, rest[0])
            if hit:
                print(f"found {hit[0]!r}")
                return
            time.sleep(1)
        sys.exit(f"timed out waiting for {rest[0]!r}")
    elif command == "shot":
        open(rest[0], "wb").write(adb(serial, "exec-out", "screencap", "-p", binary=True))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
