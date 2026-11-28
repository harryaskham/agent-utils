#!/usr/bin/env python3
"""Refresh extensions/lib/tts-voice-styles.json: the express-as styles each Azure voice takes.

/tts style=auto lets a classifier choose among the speaking voice's own styles, and
Azure rejects any other style with HTTP 400 (the line is then not spoken), so the list
must follow the service. This reads the resource's voice list with a Microsoft Entra
token (AZURE_SPEECH_AZ, e.g. az-token, else az) and writes {voice: [styles]} for every
voice with styles, plus every MAI voice (an empty list: no styles). The same source as
tools' cli/ssml/scripts/refresh-styles.py.

Usage: scripts/refresh-tts-styles.py [ENDPOINT]   (default $AZURE_SPEECH_ENDPOINT)
The token is used only in a request header and never printed.
"""
import json
import os
import pathlib
import re
import subprocess
import sys
import urllib.request

OUT = pathlib.Path(__file__).resolve().parent.parent / "extensions" / "lib" / "tts-voice-styles.json"


def main() -> int:
    endpoint = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("AZURE_SPEECH_ENDPOINT", "")).rstrip("/")
    if not endpoint.startswith("https://"):
        print("usage: refresh-tts-styles.py https://RESOURCE.cognitiveservices.azure.com", file=sys.stderr)
        return 2
    root = re.sub(r"/tts(/cognitiveservices/v1)?$", "", endpoint)
    az = os.environ.get("AZURE_SPEECH_AZ") or "az"
    token = json.loads(subprocess.run(
        [az, "account", "get-access-token", "--resource", "https://cognitiveservices.azure.com/",
         "--output", "json", "--only-show-errors"],
        check=True, capture_output=True, timeout=60).stdout)["accessToken"]
    request = urllib.request.Request(f"{root}/tts/cognitiveservices/voices/list",
                                     headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(request, timeout=60) as response:
        voices = json.load(response)
    catalog = {v["ShortName"]: sorted(v["StyleList"]) for v in voices if v.get("StyleList")}
    for v in voices:
        if ":MAI-" in v["ShortName"]:
            catalog.setdefault(v["ShortName"], [])
    lines = [f"{json.dumps(voice, ensure_ascii=False)}: {json.dumps(styles)}" for voice, styles in sorted(catalog.items())]
    OUT.write_text("{\n" + ",\n".join(lines) + "\n}\n")
    print(f"{OUT}: {len(catalog)} voices, {sum(1 for s in catalog.values() if not s)} without styles")
    return 0


if __name__ == "__main__":
    sys.exit(main())
