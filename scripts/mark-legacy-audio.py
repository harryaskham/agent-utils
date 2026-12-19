#!/usr/bin/env python3
"""Audit a pi-daemon session, optionally marking legacy audio while offline.
Never unlinks media. The worker's normal all-conversation/inbox sweep owns eviction.
"""
import argparse
import collections
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile


def classify(db, session):
    submissions = {}
    for (raw,) in db.execute('SELECT record FROM submissions'):
        sub = json.loads(raw)
        if 'entry' in sub:
            submissions[sub['entry']] = sub.get('requestId') or ''
    prefix = 'ahp-session:/' + session + '/content/'
    uri = re.compile(re.escape(prefix) + r'([0-9a-f]{64})')
    classes = collections.defaultdict(set)
    receipts = {}
    for eid, raw in db.execute('SELECT id, record FROM entries WHERE instr(record,?) > 0', (prefix,)):
        e = json.loads(raw)
        messages = e.get('model') or []
        m = messages[0] if len(messages) == 1 else {}
        parts = m.get('content') or []
        request = submissions.get(eid, '')
        for key in set(uri.findall(raw)):
            category = 'keep'
            if m.get('role') == 'toolResult' and not m.get('isError'):
                if m.get('toolName') == 'read' and len(parts) == 1 and attachment(parts[0], prefix + key):
                    category = 'read'
                if m.get('toolName') == 'audio_share':
                    details = m.get('details') or {}
                    stored = (details.get('sharedAudio') or {}).get('stored') or []
                    shared = details.get('media') or []
                    if len(stored) == len(shared) == 1 and shared[0].get('uri') == prefix + key:
                        category = 'archive'
                        receipts[key] = stored[0]
            if m.get('role') == 'user' and isinstance(parts, list):
                for part in parts:
                    if not attachment(part, prefix + key):
                        continue
                    if re.fullmatch(r'audio-[0-9a-f-]{36}-\d+', request) and part['text'].startswith('[Attachment "stream-'):
                        category = 'stream'
                    elif re.fullmatch(r'voice:\d+:\d+|local-voice-\d+-[a-z0-9]+', request) and part['text'].startswith('[Attachment "voice-turn-'):
                        category = 'voice'
            classes[key].add(category)
    return classes, receipts


def attachment(part, uri):
    if not isinstance(part, dict) or part.get('type') != 'text':
        return False
    text = part.get('text', '')
    return text.startswith('[Attachment "') and ' (audio/' in text and text.endswith(': ' + uri + ']')


def migrate(root, archive, apply=False):
    root = root.resolve(strict=True)
    media = root / 'media'
    if media.is_symlink():
        raise ValueError('Refusing symlinked media directory')
    database = root / 'session.sqlite'
    db = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)
    try:
        db.execute('BEGIN')
        classes, receipts = classify(db, root.name)
    finally:
        db.close()
    totals = collections.Counter()
    sizes = collections.Counter()
    for key, sources in classes.items():
        if 'keep' in sources:
            continue
        blob, sidecar = media / key, media / (key + '.json')
        if any(f.is_symlink() or not f.is_file() for f in (blob, sidecar)):
            continue
        info = blob.stat()
        if not 0 < info.st_size <= 2 * 1024**2:
            continue
        previous = sidecar.read_bytes()
        meta = json.loads(previous)
        mime = meta.get('mimeType', '')
        if set(meta) != {'mimeType'} or not mime.startswith('audio/'):
            continue
        data = blob.read_bytes()
        if hashlib.sha256(mime.encode() + b'\n' + data).hexdigest() != key:
            continue
        archived = 'archive' in sources
        if archived:
            receipt = receipts[key]
            src = Path(receipt.get('path') or '')
            if not (src.is_absolute() and src.parent.parent == archive and not src.parent.is_symlink()
                    and not src.is_symlink() and src.is_file() and src.name.startswith('aud-')
                    and src.stat().st_size == len(data) and hashlib.sha256(data).hexdigest() == receipt.get('sha256')
                    and src.read_bytes() == data):
                continue
        category = 'archive' if archived else '+'.join(sorted(sources))
        totals[category] += 1
        sizes[category] += info.st_size
        if apply:
            meta.update(at=info.st_mtime_ns // 1000000)
            meta['archivedAudio' if archived else 'temporaryAudio'] = True
            with tempfile.NamedTemporaryFile(dir=media, delete=False) as tmp:
                tmp.write(json.dumps(meta).encode())
                tmp.flush()
                os.fsync(tmp.fileno())
            try:
                if previous != sidecar.read_bytes() or blob.stat().st_mtime_ns != info.st_mtime_ns:
                    raise RuntimeError('Media changed; stop the daemon before applying')
                os.replace(tmp.name, sidecar)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
    return {k: {'items': v, 'bytes': sizes[k]} for k, v in totals.items()}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('session', type=Path)
    parser.add_argument('--archive', type=Path, default=Path.home() / '.local/state/agent-utils/audio')
    parser.add_argument('--apply-offline', action='store_true', help='Confirm daemon is stopped and atomically mark verified sidecars')
    args = parser.parse_args()
    print(json.dumps({'marked' if args.apply_offline else 'eligible': migrate(args.session, args.archive.resolve(), args.apply_offline)}))
