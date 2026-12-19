import hashlib
import json
from pathlib import Path
import runpy
import sqlite3
from tempfile import TemporaryDirectory
import unittest

migrate = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/mark-legacy-audio.py'))['migrate']


class Legacy(unittest.TestCase):
    def test_dry_run_apply_and_repeat(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve() / 'testing'
            media = root / 'media'
            media.mkdir(parents=True)
            archive = root / 'archive'
            (archive / 'demo').mkdir(parents=True)
            db = sqlite3.connect(root / 'session.sqlite')
            db.executescript('CREATE TABLE entries(id INTEGER PRIMARY KEY, record TEXT); CREATE TABLE submissions(record TEXT);')
            def add(name, role='toolResult', request='', shared=False):
                key = hashlib.sha256(b'audio/ogg\n' + name.encode()).hexdigest()
                uri = 'ahp-session:/testing/content/' + key
                (media / key).write_bytes(name.encode())
                sidecar = media / (key + '.json')
                sidecar.write_text('{"mimeType":"audio/ogg"}')
                text = f'[Attachment "voice-turn-2.ogg" (audio/ogg, {len(name)} bytes): {uri}]'
                message = {'role': role, 'content': [{'type': 'text', 'text': text}], 'toolName': 'read'}
                if shared:
                    target = archive / 'demo' / ('aud-' + name)
                    target.write_bytes(name.encode() if name == 'good' else b'bad')
                    saved = {'path': str(target), 'sha256': hashlib.sha256(name.encode()).hexdigest()}
                    message.update(toolName='audio_share', details={'media': [{'uri': uri}], 'sharedAudio': {'stored': [saved]}})
                eid = db.execute('insert into entries(record) values(?)', (json.dumps({'model': [message]}),)).lastrowid
                db.execute('insert into submissions values(?)', (json.dumps({'entry': eid, 'requestId': request}),))
                return sidecar
            read = add('read')
            add('duplicate')
            add('duplicate', 'user')
            add('upload', 'user')
            add('voice', 'user', 'voice:1:2')
            add('good', shared=True)
            add('mismatch', shared=True)
            db.commit()
            db.close()
            expected = migrate(root, archive)
            self.assertEqual(set(expected), {'archive', 'read', 'voice'})
            self.assertEqual(expected['read']['items'], 1)
            self.assertNotIn('temporaryAudio', read.read_text())
            self.assertEqual(migrate(root, archive, True), expected)
            self.assertTrue(json.loads(read.read_text())['temporaryAudio'])
            self.assertEqual(migrate(root, archive, True), {})
            self.assertEqual(len(list(media.iterdir())), 12)


if __name__ == '__main__':
    unittest.main()
