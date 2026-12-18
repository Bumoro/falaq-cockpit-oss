"""Durable, minimized follow-ups. This module never leases or ACKs Cockpit events."""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import time
import urllib.request
import urllib.error

URL = 'http://127.0.0.1:8644/webhooks/cockpit-followup'
UUID = re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
CHAT = re.compile(r'(mini|laptop):ck-[a-z0-9-]{1,40}')
KINDS = {'chat.needs_you', 'chat.cleared', 'chat.finished', 'chat.ended', 'chat.prompt_undelivered'}
MAX_ROWS = 10000
FOLLOW_SECONDS = 7 * 86400
# shortcut: ambiguous HTTP attempts retry for four minutes, then need operator reconciliation.
# Never re-sign an uncertain delivery after the receiver's five-minute replay window.
RETRY_SECONDS = 240


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('WAKE_REDIRECT_REFUSED')


def private_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError('WAKE_FILE_PERMISSIONS')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            value = stream.read(1025)
        if len(value) > 1024:
            raise ValueError('WAKE_FILE_SIZE')
        return value
    finally:
        os.close(fd)


def signing_key(path):
    value = private_file(path).strip()
    if not value.startswith(b'whsec_'):
        raise ValueError('WAKE_KEY_INVALID')
    key = base64.b64decode(value[6:], validate=True)
    if len(key) != 32 or not key.strip(b'\x00 \t\r\n\v\f'):
        raise ValueError('WAKE_KEY_INVALID')
    return key


def signed_headers(body, event_id, timestamp, key):
    signed = event_id.encode() + b'.' + str(timestamp).encode() + b'.' + body
    signature = base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
    return {'Content-Type': 'application/json', 'webhook-id': event_id,
            'webhook-timestamp': str(timestamp), 'webhook-signature': 'v1,' + signature}


def post(body, event_id, timestamp, key):
    # No DNS, proxy, redirects, configurable recipient, or network-facing listener.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(URL, data=body, headers=signed_headers(body, event_id, timestamp, key))
    with opener.open(request, timeout=10) as response:
        receipt = json.loads(response.read(4097))
        return (response.status in (200, 202) and receipt.get('status') in ('accepted', 'duplicate')
                and receipt.get('delivery_id') == 'mcp-event:' + event_id)


def events(batch, warn):
    result, visited = [], 0
    def walk(rows, depth=0):
        nonlocal visited
        if depth > 16 or not isinstance(rows, list):
            warn('invalid_event')
            return
        for row in rows:
            visited += 1
            if visited > 1000:
                warn('batch_limit')
                return
            if not isinstance(row, dict):
                warn('invalid_event')
                continue
            if row.get('type') == 'digest':
                data = row.get('data')
                if not isinstance(data, dict):
                    warn('invalid_event')
                    continue
                walk(data.get('events', []), depth + 1)
                walk(data.get('overflowEvents', []), depth + 1)
            else:
                result.append(row)
    walk(batch.get('events', []))
    return result


class Outbox:
    def __init__(self, directory, now=time.time):
        self.now = now
        directory = Path(directory)
        if not directory.is_absolute():
            raise ValueError('WAKE_DIRECTORY_INVALID')
        directory.mkdir(mode=0o700, exist_ok=True)
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError('WAKE_DIRECTORY_PERMISSIONS')
        path = directory / 'outbox.sqlite3'
        fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        os.close(fd)
        self._check_database(path)
        self.db = sqlite3.connect(path)
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS approvals (
                id TEXT PRIMARY KEY, chat TEXT, created_at INTEGER,
                expires INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
            CREATE TABLE IF NOT EXISTS warnings (reason TEXT PRIMARY KEY, count INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS wakes (
                id TEXT PRIMARY KEY, body BLOB NOT NULL, started INTEGER,
                status TEXT NOT NULL DEFAULT 'pending');
        ''')

    @staticmethod
    def _check_database(path):
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError('WAKE_DATABASE_PERMISSIONS')

    def close(self):
        self.db.close()

    def mark_warned(self):
        with self.db:
            self.db.execute("UPDATE wakes SET status='uncertain_notified' WHERE status='uncertain'")
            self.db.execute('UPDATE warnings SET count=0')

    def _warn(self, reason):
        self.db.execute('INSERT INTO warnings VALUES (?,1) ON CONFLICT(reason) DO UPDATE SET count=count+1', (reason,))

    def _put(self, approval, kind, at, chat=None, created_at=None):
        payload = {'event_type': 'cockpit.followup', 'approval_id': approval, 'reason': kind,
                   'event_at': at, 'chat_id': chat or '', 'chat_created_at': created_at or 0}
        identity = {'approval_id': approval, 'reason': kind} if kind.startswith('approval.') else payload
        canonical = json.dumps(identity, sort_keys=True, separators=(',', ':')).encode()
        event_id = hashlib.sha256(canonical).hexdigest()
        if self.db.execute('SELECT 1 FROM wakes WHERE id=?', (event_id,)).fetchone():
            return
        if self.db.execute('SELECT count(*) FROM wakes').fetchone()[0] >= MAX_ROWS:
            self._warn('capacity')
            return
        payload['eventId'] = event_id
        self.db.execute('INSERT INTO wakes (id,body) VALUES (?,?)',
                        (event_id, json.dumps(payload, sort_keys=True, separators=(',', ':')).encode()))

    def stage(self, batch):
        with self.db:
            rows = events(batch, self._warn)
            expired = self.db.execute('UPDATE approvals SET active=0 WHERE active=1 AND expires<=?', (int(self.now()),)).rowcount
            if expired:
                self._warn('followup_expired')
            # Decisions first: completion can precede approval.decided in the same lease.
            for row in rows:
                if row.get('type') != 'approval.decided':
                    continue
                data = row.get('data')
                if not isinstance(data, dict):
                    self._warn('invalid_approval')
                    continue
                host, ident, decision = row.get('host'), data.get('id'), data.get('decision')
                if host not in ('mini', 'laptop') or not isinstance(ident, str) or not UUID.fullmatch(ident) or decision not in ('approved', 'denied', 'expired', 'failed'):
                    self._warn('invalid_approval')
                    continue
                approval = host + ':' + ident
                chat, created_at = None, None
                if decision == 'approved':
                    hint = host + ':' + str(row.get('chat', ''))
                    instance = row.get('chatCreatedAt')
                    if CHAT.fullmatch(hint) and type(instance) is int and 0 < instance < 2**53:
                        chat, created_at = hint, instance
                    elif row.get('chat'):
                        self._warn('missing_instance')
                    old = self.db.execute('SELECT chat,created_at,active FROM approvals WHERE id=?', (approval,)).fetchone()
                    if old and old[0] and (chat, created_at) != old[:2]:
                        # Fail closed on conflicting hints, without blocking the notification lease.
                        self._warn('correlation_conflict')
                        self.db.execute('UPDATE approvals SET active=0 WHERE id=?', (approval,))
                        continue
                    if not old:
                        if self.db.execute('SELECT count(*) FROM approvals').fetchone()[0] >= MAX_ROWS:
                            self._warn('capacity')
                        else:
                            self.db.execute('INSERT INTO approvals (id,chat,created_at,expires) VALUES (?,?,?,?)',
                                            (approval, chat, created_at, int(self.now()) + FOLLOW_SECONDS))
                    elif old[2] and not old[0] and chat:
                        self.db.execute('UPDATE approvals SET chat=?,created_at=? WHERE id=?', (chat, created_at, approval))
                # Source emit-before-save duplicates converge even if timestamps/hints differ.
                self._put(approval, 'approval.' + decision, '', chat, created_at)
            for row in rows:
                if not isinstance(row.get('type'), str) or row['type'] not in KINDS:
                    continue
                chat = str(row.get('host', '')) + ':' + str(row.get('chat', ''))
                matches = self.db.execute('SELECT id,created_at FROM approvals WHERE chat=? AND active=1', (chat,)).fetchall()
                if not matches:
                    continue
                at = row.get('ts')
                if not isinstance(at, str) or not re.fullmatch(r'\d{4}-\d\d-\d\dT[\d:.]+Z', at):
                    self._warn('invalid_chat')
                    continue
                for approval, created_at in matches:
                    self._put(approval, row['type'], at, chat, created_at)
                if row['type'] == 'chat.ended':
                    self.db.execute('UPDATE approvals SET active=0 WHERE chat=?', (chat,))
            if batch.get('gap'):
                # Fixed lease cursor identifies a gap retry; never include the cursor in the wake.
                gap = hashlib.sha256(str(batch.get('cursor', '')).encode()).hexdigest()
                for approval, chat, created_at in self.db.execute('SELECT id,chat,created_at FROM approvals WHERE chat IS NOT NULL AND active=1').fetchall():
                    self._put(approval, 'events.gap', gap, chat, created_at)

    def drain(self, key, sender=post):
        # Bounded work per three-minute poll. Uncertain rows are retained, never silently replayed.
        deadline = time.monotonic() + 45
        for event_id, body, started in self.db.execute("SELECT id,body,started FROM wakes WHERE status='pending' ORDER BY rowid LIMIT 20").fetchall():
            if time.monotonic() >= deadline:
                break
            now = int(self.now())
            fresh = started is None
            if started is not None and (now < started or now - started > RETRY_SECONDS):
                with self.db:
                    self.db.execute("UPDATE wakes SET status='uncertain' WHERE id=?", (event_id,))
                continue
            if started is None:
                started = now
                with self.db:
                    self.db.execute('UPDATE wakes SET started=? WHERE id=?', (started, event_id))
            try:
                accepted = sender(body, event_id, started, key)
            except urllib.error.URLError as error:
                accepted = False
                # Connection refused on the first attempt proves no HTTP admission occurred.
                if fresh and isinstance(error.reason, ConnectionRefusedError):
                    with self.db:
                        self.db.execute('UPDATE wakes SET started=NULL WHERE id=?', (event_id,))
            except Exception:
                accepted = False
            if accepted:
                with self.db:
                    self.db.execute("UPDATE wakes SET status='admitted' WHERE id=?", (event_id,))
        return (self.db.execute("SELECT count(*) FROM wakes WHERE status='uncertain'").fetchone()[0]
                + self.db.execute("SELECT coalesce(sum(count),0) FROM warnings").fetchone()[0])
