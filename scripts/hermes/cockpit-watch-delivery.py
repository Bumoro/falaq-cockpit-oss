"""Sole ACKer. Deploy-only deterministic script; no scheduler auto-delivery."""
import asyncio, json, os, stat, pathlib, subprocess, urllib.request, urllib.parse, ipaddress, fcntl, sys, tempfile, re

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('MCP_REDIRECT_REFUSED')

class MCP:
    def __init__(self, url, token):
        endpoint=urllib.parse.urlsplit(url)
        if not endpoint.hostname or endpoint.username is not None or endpoint.password is not None or endpoint.fragment or endpoint.query:
            raise ValueError('MCP_ENDPOINT_INVALID')
        try: loopback=ipaddress.ip_address(endpoint.hostname).is_loopback
        except ValueError: loopback=False
        if endpoint.scheme!='https' and not (endpoint.scheme=='http' and loopback):
            raise ValueError('MCP_ENDPOINT_INVALID')
        # Validate malformed ports up front. HTTP is reserved for literal loopback tests.
        endpoint.port
        self.url, self.token = url, token
        self.opener=urllib.request.build_opener(NoRedirect())
    async def __call__(self, args):
        body = json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'cockpit_events','arguments':args}}).encode()
        request = urllib.request.Request(self.url, data=body, headers={'Authorization':'Bearer '+self.token,'Content-Type':'application/json'})
        with self.opener.open(request, timeout=30) as response: result=json.load(response)
        if result.get('error'): raise RuntimeError('MCP_ERROR')
        result=result['result']
        if result.get('isError'): raise RuntimeError('MCP_TOOL_ERROR')
        if 'structuredContent' in result: return result['structuredContent']
        if 'content' in result: return json.loads(next(x['text'] for x in result['content'] if x.get('type')=='text'))
        return result

def text_only(message):
    # hermes send interprets MEDIA tags even when reading stdin. Neutralize the
    # fixed directive token in one bounded linear scan; event prose stays data.
    parts=[]; index=0
    while index<len(message):
        if message[index:index+6].upper()=='MEDIA:':
            parts.append(message[index:index+5]+'∶');index+=6
        else: parts.append(message[index]);index+=1
    return ''.join(parts).replace('[[as_document]]','[as_document]').replace('[[audio_as_voice]]','[audio_as_voice]')

UNWRAP=re.compile(r'<<<UNTRUSTED_CHAT_OUTPUT[^\n]*>>>\n?|\n?<<<END_UNTRUSTED_CHAT_OUTPUT>>>')

def plain(value, limit=300):
    # Cockpit wraps chat text for agents; the operator reads it directly, so show only the text.
    text=' '.join(UNWRAP.sub('',str(value or '')).split())
    return text if len(text)<=limit else text[:limit-1].rstrip()+'…'

def format_batch(batch):
    lines=[]; peers=[]; waiting={}; emitted=set(); cleared={}; local=set(); local_waiting={}; chats={}
    if batch.get('gap'): lines.append('⚠️ Some earlier updates were lost. Ask me for current status.')
    def chat_id(row):
        return row.get('chatId') or str(row.get('host',''))+':'+str(row.get('chat',''))
    def collect(rows):
        for row in rows:
            data=row.get('data',{}) or {}
            if row.get('type')=='digest': collect(data.get('events',[]))
            elif row.get('type')=='local.waiting': local_waiting[row.get('host','')]=data
            elif row.get('type')=='chat.cleared':
                chat=chat_id(row); waiting.pop(chat,None); cleared[chat]=row
            elif row.get('type')=='chat.needs_you':
                chat=chat_id(row); previous=waiting.get(chat); cleared.pop(chat,None)
                bound=(data.get('pending',{}) or {}).get('promptId')
                previous_bound=previous and ((previous.get('data') or {}).get('pending') or {}).get('promptId')
                # Fallbacks and bound upgrades describe one episode until chat.cleared.
                if previous is None or bound or not previous_bound:
                    previous=row
                waiting[chat]=previous
    collect(batch.get('events',[]))
    def name(row, data):
        host=str(row.get('host','')); chat=str(row.get('chat',''))
        title=plain(data.get('title'),80)
        return (title or chat or 'A chat')+(f' ({host})' if host else '')
    def chat_block(row, text, count=1):
        if not row.get('chat') and not row.get('chatId'):
            lines.append(text); return
        chat=chat_id(row)
        if chat not in chats:
            chats[chat]={'messages':[], 'count':0}; lines.append(chats[chat])
        group=chats[chat]; group['count']+=count
        if text not in group['messages']: group['messages'].append(text)
    def event(row):
        data=row.get('data',{}) or {}; kind=row.get('type'); chat=chat_id(row)
        if kind=='digest':
            lines.append('🗞 Cockpit digest / ملخص التحديثات')
            for child in data.get('events',[]): event(child)
            n=len(data.get('overflowEvents',[]))
            if n: lines.append(f'+{n} more; ask me for the list.')
            if data.get('overflowUnavailable'): lines.append(f"+{data['overflowUnavailable']} more not shown; ask me for current status.")
        elif kind=='chat.needs_you':
            if chat in emitted or waiting.get(chat) is not row: return
            emitted.add(chat)
            pending=data.get('pending',{}) or {}
            what=plain(pending.get('message'),160)
            tool=plain(pending.get('tool'),80)
            if not what: what={'permission':'needs your permission','plan':'needs your approval for the plan','question':'has a question for you'}.get(pending.get('kind'),'needs your attention')
            if tool and tool not in what: what+=f' ({tool})'
            block=[f'⏳ {name(row,data)}: {what}']
            for option in pending.get('options',[]): block.append(f"   {option['key']}. {plain(option.get('label'),120)}")
            prompt=pending.get('promptId')
            if not prompt: block.append("Open Cockpit /m — this one can't be answered from Telegram yet")
            elif pending.get('kind')=='question': block.append('Reply here with the number')
            elif pending.get('kind') in ('permission','plan'): block.append('Tap Approve in the Falaq Approvals bot')
            else: block.append('Open Cockpit /m')
            block.append(f'chat: {chat}'+(f' · prompt {str(prompt)[:8]}' if prompt else ''))
            chat_block(row,'\n'.join(block))
        elif kind=='chat.cleared':
            if chat not in emitted and cleared.get(chat) is row:
                emitted.add(chat); chat_block(row,f'✅ {name(row,data)} no longer needs you')
        elif kind=='local.waiting':
            host=row.get('host','')
            if host not in local:
                data=local_waiting[host]
                local.add(host); lines.append('⏳ '+plain(data.get('message') or f"{data.get('count',0)} Claude sessions on {host} are waiting at the screen",160))
        elif kind=='chat.finished':
            output=plain(data.get('output'))
            chat_block(row,f'✅ {name(row,data)} finished'+(f':\n{output}' if output else '.'))
        elif kind=='chat.ended': chat_block(row,f'⏹ {name(row,data)} ended.')
        elif kind=='chat.prompt_undelivered': chat_block(row,f'⚠️ {name(row,data)}: the first prompt was not delivered. Check it in Cockpit.')
        elif kind=='approval.pending':
            prompt=plain(data.get('prompt'),200)
            lines.append('🔐 A dev chat request needs your approval'+(f': “{prompt}”' if prompt else '')+'\n'+str(data.get('url') or 'Open the paired Cockpit to approve or deny.'))
        elif kind=='approval.decided': lines.append('🔐 Dev request '+str(data.get('decision') or 'updated')+'.')
        elif kind in ('queue.delivered','queue.failed'):
            ok=kind=='queue.delivered'; reason=plain(data.get('reason'),120)
            chat_block(row,('📨 Queued message delivered to ' if ok else '⚠️ Queued message failed for ')+name(row,data)+('' if ok or not reason else f': {reason}'))
        elif kind in ('peer.online','peer.offline'):
            peers.append(str(data.get('peer') or row.get('host') or 'a host')+(' back online' if kind=='peer.online' else ' offline'))
        else: lines.append(str(kind)+': '+chat)
    for row in batch.get('events',[]): event(row)
    if peers: lines.append('🖥 '+', '.join(dict.fromkeys(peers))+'.')
    blocks=[]
    for line in lines:
        if isinstance(line,dict):
            header,separator,tail='\n'.join(line['messages']).partition('\n')
            line=header+(f" (×{line['count']})" if line['count']>1 else '')+separator+tail
        blocks.append(line)
    return '\n\n'.join(blocks)

async def deliver_batch(cockpit_events, compose, send_telegram, stage_wakes=None):
    batch=await cockpit_events({'limit':50})
    if not batch.get('events') and not batch.get('gap'): return {'status':'silent'}
    # Commit follow-ups before the sole ACKer can advance its delivered cursor.
    if stage_wakes is not None: stage_wakes(batch)
    message=await compose(batch)
    receipt=await send_telegram(message)
    if not receipt or receipt.get('ok') is not True: raise RuntimeError('SEND_UNCONFIRMED')
    await cockpit_events({'ack':batch['cursor'],'limit':1})
    return {'status':'delivered','cursor':batch['cursor']}

def read_token(path):
    descriptor=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        info=os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode)!=0o600 or info.st_uid!=os.getuid():
            raise ValueError('TOKEN_FILE_INVALID')
        with os.fdopen(descriptor,'r',encoding='ascii',closefd=False) as handle: token=handle.read(256).strip()
        if len(token)!=64 or any(char not in '0123456789abcdefABCDEF' for char in token):
            raise ValueError('TOKEN_FILE_INVALID')
        return token
    finally: os.close(descriptor)

class ConfigError(ValueError):
    pass

CONFIG_PATH=pathlib.Path(__file__).with_name('cockpit-watch-config.json')

def validate_config(config):
    if not isinstance(config,dict) or any(not isinstance(config.get(key),str) or not config[key] for key in ('token_file','telegram_chat_id','hermes_bin','mcp_url','lock_dir')):
        raise ConfigError('COCKPIT_WATCH_CONFIG_INVALID: required settings missing')
    if not re.fullmatch(r'-?[0-9]+',config['telegram_chat_id']) or not pathlib.Path(config['token_file']).is_absolute() or not pathlib.Path(config['hermes_bin']).is_absolute() or not pathlib.Path(config['lock_dir']).is_absolute():
        raise ConfigError('COCKPIT_WATCH_CONFIG_INVALID: target or absolute paths invalid')
    try: MCP(config['mcp_url'],'')
    except ValueError: raise ConfigError('COCKPIT_WATCH_CONFIG_INVALID: MCP endpoint invalid') from None
    if 'wake' in config:
        wake=config['wake']
        if not isinstance(wake,dict) or set(wake)!={'directory','secret_file'} or any(not isinstance(wake[key],str) or not pathlib.Path(wake[key]).is_absolute() for key in wake):
            raise ConfigError('COCKPIT_WATCH_CONFIG_INVALID: wake paths invalid')
    return config

def read_config(path=None):
    # Scheduler environments are unspecified; all delivery settings live beside this script.
    try:
        descriptor=os.open(path or CONFIG_PATH,os.O_RDONLY|os.O_NOFOLLOW)
        try:
            info=os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode)!=0o600 or info.st_uid!=os.getuid() or info.st_size>16384:
                raise ConfigError('COCKPIT_WATCH_CONFIG_INVALID: expected owner-only regular file (0600)')
            with os.fdopen(descriptor,'r',encoding='utf-8',closefd=False) as handle:
                return validate_config(json.load(handle))
        finally: os.close(descriptor)
    except ConfigError: raise
    except (OSError,ValueError):
        raise ConfigError('COCKPIT_WATCH_CONFIG_UNAVAILABLE: install a valid owner-only cockpit-watch-config.json beside the delivery script') from None

def write_config():
    config=validate_config({
        'token_file':os.environ.get('COCKPIT_WATCH_TOKEN_FILE',''),
        'telegram_chat_id':os.environ.get('COCKPIT_TELEGRAM_CHAT_ID',''),
        'hermes_bin':os.environ.get('HERMES_BIN',str(pathlib.Path.home()/'.local/bin/hermes')),
        'mcp_url':os.environ.get('COCKPIT_MCP_URL','https://your-mac.example-tailnet.ts.net/mcp'),
        'lock_dir':str(pathlib.Path(os.environ.get('HERMES_HOME','/Users/Shared/falaq/hermes'))/'cron'),
    })
    read_token(config['token_file'])
    # Atomic replacement and mkstemp's 0600 mode keep settings private from creation.
    descriptor,name=tempfile.mkstemp(prefix='.cockpit-watch-config-',dir=CONFIG_PATH.parent)
    try:
        with os.fdopen(descriptor,'w',encoding='utf-8') as handle: json.dump(config,handle)
        os.replace(name,CONFIG_PATH)
    finally:
        if os.path.exists(name): os.unlink(name)

async def main(config=None):
    config=read_config() if config is None else validate_config(config)
    # Dedicated deploy-time token file; never load Hermes .env here.
    token=read_token(config['token_file'])
    target=config['telegram_chat_id']
    async def compose(batch): return format_batch(batch)
    async def send(message):
        result=subprocess.run([config['hermes_bin'],'send','--to','telegram:'+target,'--json','--file','-'],input=text_only(message),text=True,capture_output=True,timeout=120)
        try: receipt=json.loads(result.stdout)
        except ValueError: receipt={}
        return {'ok':result.returncode==0 and receipt.get('success') is True and not receipt.get('skipped') and bool(receipt.get('message_id'))}
    outbox=None
    key=None
    if 'wake' in config:
        from cockpit_wake import Outbox, signing_key
        try:
            outbox=Outbox(config['wake']['directory'])
            key=signing_key(config['wake']['secret_file'])
        except Exception:
            # A broken optional callback must not stop the existing notification service.
            await send('⚠️ Cockpit automatic follow-up is unavailable: private wake setup failed. Ordinary notifications continue; verify the callback configuration before relying on automatic results.')
    try:
        await deliver_batch(MCP(config['mcp_url'],token),compose,send,outbox.stage if outbox else None)
    finally:
        if outbox:
            try:
                uncertain=outbox.drain(key) if key is not None else 0
                if uncertain:
                    receipt=await send(f'⚠️ {uncertain} Cockpit follow-up notice(s) need review (invalid event, capacity, expired tracking or unconfirmed admission). Check the private wake outbox warnings and Hermes admission before retrying. Ordinary notifications continue; this is not a completion report.')
                    if receipt.get('ok') is True: outbox.mark_warned()
            finally: outbox.close()

if __name__=='__main__':
    try:
        if sys.argv[1:]==['--write-config']:
            write_config()
            raise SystemExit(0)
        config=read_config()
        # Poll and webhook share a nonblocking lease so concurrent runs cannot both send.
        lock=pathlib.Path(config['lock_dir'])/'cockpit-watch.lock'
        with lock.open('a') as handle:
            os.chmod(lock,0o600)
            try: fcntl.flock(handle,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError: raise SystemExit(0)
            asyncio.run(main(config))
    except ConfigError as error: raise SystemExit(str(error))
    except Exception: raise SystemExit('COCKPIT_DELIVERY_FAILED')
