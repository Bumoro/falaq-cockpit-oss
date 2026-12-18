import asyncio, importlib.util, pathlib, json, threading, unittest, tempfile, os, subprocess, sys, shutil
from unittest import mock
from http.server import HTTPServer, BaseHTTPRequestHandler
spec=importlib.util.spec_from_file_location('delivery',pathlib.Path(__file__).with_name('cockpit-watch-delivery.py'));m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class Delivery(unittest.TestCase):
 def test_receipts(self):
  for mode in ('fail','success','lost','peek','empty'):
   state={'acked':0,'acks':[],'lost':mode=='lost','sent':[]}
   class Handler(BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def do_POST(self):
     args=json.loads(self.rfile.read(int(self.headers['Content-Length'])))['params']['arguments']
     if 'ack' in args:
      state['acks'].append(args['ack'])
      if state['lost']: state['lost']=False;self.send_error(503);return
      state['acked']=int(args['ack'])
     rows=[] if mode=='empty' else [{'seq':n,'type':'chat.finished','host':'mini','chat':'ck-h-x','data':{'output':'done'}} for n in (1,2) if n>state['acked']][:args['limit']]
     out={'jsonrpc':'2.0','id':1,'result':{'structuredContent':{'events':rows,'cursor':str(rows[-1]['seq'] if rows else state['acked'])}}}
     self.send_response(200);self.end_headers();self.wfile.write(json.dumps(out).encode())
   server=HTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever);thread.start()
   try:
    client=m.MCP('http://127.0.0.1:'+str(server.server_port),'fixture')
    async def compose(batch): return m.format_batch(batch)
    async def send(text):
     state['sent'].append(text)
     if mode=='peek': self.assertEqual((await client({'limit':1}))['cursor'],'1')
     return {'ok':mode!='fail'}
    try: asyncio.run(m.deliver_batch(client,compose,send))
    except Exception: self.assertIn(mode,('fail','lost'))
    if mode in ('fail','lost'):
     self.assertEqual(state['acked'],0);self.assertEqual(len(asyncio.run(client({'limit':50}))['events']),2)
    elif mode=='empty': self.assertEqual(state['sent'],[]);self.assertEqual(state['acks'],[])
    else: self.assertEqual(state['acks'],['2']);self.assertEqual(state['acked'],2)
   finally: server.shutdown();thread.join();server.server_close()
 def test_endpoint_and_redirect(self):
  for url in ('http://example.com/mcp','http://localhost/mcp','https://user:pass@example.com/mcp','file:///tmp/token','https://example.com/mcp#secret'):
   with self.assertRaises(ValueError): m.MCP(url,'fixture-private-key')
  received=[]
  class Target(BaseHTTPRequestHandler):
   def log_message(self,*a): pass
   def do_GET(self): received.append(self.headers.get('Authorization'));self.send_response(200);self.end_headers()
   do_POST=do_GET
  target=HTTPServer(('127.0.0.1',0),Target)
  class Redirect(BaseHTTPRequestHandler):
   def log_message(self,*a): pass
   def do_POST(self):
    self.send_response(302);self.send_header('Location','http://127.0.0.1:'+str(target.server_port)+'/steal');self.end_headers()
  source=HTTPServer(('127.0.0.1',0),Redirect)
  threads=[threading.Thread(target=x.serve_forever) for x in (source,target)]
  for thread in threads: thread.start()
  try:
   with self.assertRaisesRegex(RuntimeError,'MCP_REDIRECT_REFUSED'):
    asyncio.run(m.MCP('http://127.0.0.1:'+str(source.server_port)+'/mcp','fixture-private-key')({'limit':1}))
   self.assertEqual(received,[])
  finally:
   source.shutdown();target.shutdown()
   for thread in threads: thread.join()
   source.server_close();target.server_close()
 def test_token_file(self):
  with tempfile.TemporaryDirectory() as folder:
   p=pathlib.Path(folder)/'token';p.write_text('a'*64+'\n');p.chmod(0o600)
   self.assertEqual(m.read_token(p),'a'*64)
   p.chmod(0o644)
   with self.assertRaises(ValueError): m.read_token(p)
   p.chmod(0o600);p.write_text('not-a-key')
   with self.assertRaises(ValueError): m.read_token(p)
   link=p.with_name('link');link.symlink_to(p)
   with self.assertRaises(OSError): m.read_token(link)
 def test_config_permissions_and_missing(self):
  with tempfile.TemporaryDirectory() as folder:
   path=pathlib.Path(folder)/'cockpit-watch-config.json'
   with self.assertRaisesRegex(m.ConfigError,'CONFIG_UNAVAILABLE'): m.read_config(path)
   config={'token_file':str(path.parent/'token'),'telegram_chat_id':'123','hermes_bin':'/fixture/hermes','mcp_url':'https://example.com/mcp','lock_dir':folder}
   path.write_text(json.dumps(config));path.chmod(0o600)
   self.assertEqual(m.read_config(path),config)
   path.chmod(0o644)
   with self.assertRaisesRegex(m.ConfigError,'owner-only'): m.read_config(path)
   path.chmod(0o600)
   with mock.patch.object(m.os,'getuid',return_value=os.getuid()+1):
    with self.assertRaisesRegex(m.ConfigError,'owner-only'): m.read_config(path)
   link=path.with_name('link');link.symlink_to(path)
   with self.assertRaises(m.ConfigError): m.read_config(link)
   path.write_text('{}')
   with self.assertRaisesRegex(m.ConfigError,'required settings'): m.read_config(path)
 def test_installer_persists_scheduler_settings(self):
  with tempfile.TemporaryDirectory() as folder:
   root=pathlib.Path(folder);scripts=root/'scripts';scripts.mkdir()
   deployed=scripts/'cockpit-watch-delivery.py';shutil.copyfile(m.__file__,deployed)
   token=root/'token';token.write_text('a'*64);token.chmod(0o600)
   hermes=root/'hermes';calls=root/'calls'
   hermes.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "'+str(calls)+'"\n');hermes.chmod(0o700)
   env={**os.environ,'HERMES_HOME':str(root),'HERMES_BIN':str(hermes),'HERMES_PYTHON':sys.executable,'COCKPIT_DELIVERY_ADAPTER_READY':'1','COCKPIT_WATCH_TOKEN_FILE':str(token),'COCKPIT_TELEGRAM_CHAT_ID':'-123'}
   install=pathlib.Path(__file__).with_name('cockpit-watch.sh')
   result=subprocess.run(['bash',str(install)],env=env,capture_output=True,text=True)
   self.assertEqual(result.returncode,0,result.stderr)
   self.assertIn('--no-agent',calls.read_text())
   path=scripts/'cockpit-watch-config.json';config=m.read_config(path)
   self.assertEqual(config['telegram_chat_id'],'-123')
   self.assertEqual(config['token_file'],str(token))
   self.assertEqual(config['lock_dir'],str(root/'cron'))
   # No installer variables survive into this simulated scheduler invocation.
   args=[]
   class Client:
    def __init__(self,url,key):
     self.url=url;args.append((url,key))
    async def __call__(self,arg):
     args.append(arg)
     return {'events':[{'type':'approval.decided','data':{'id':'fixture','decision':'approved'}}],'cursor':'1'}
   with mock.patch.dict(os.environ,{},clear=True),mock.patch.object(m,'CONFIG_PATH',path),mock.patch.object(m,'MCP',Client),mock.patch.object(m.subprocess,'run',return_value=subprocess.CompletedProcess([],0,'{"success":true,"message_id":"receipt"}')) as send:
    asyncio.run(m.main())
    self.assertEqual(send.call_args.args[0][:4],[str(hermes),'send','--to','telegram:-123'])
   self.assertIn({'ack':'1','limit':1},args)
   # Missing runtime config fails clearly before networking or delivery.
   path.unlink()
   failed=subprocess.run([sys.executable,str(deployed)],env={'PATH':os.environ['PATH']},capture_output=True,text=True)
   self.assertNotEqual(failed.returncode,0)
   self.assertIn('COCKPIT_WATCH_CONFIG_UNAVAILABLE',failed.stderr)
   calls.unlink();token.chmod(0o644)
   rejected=subprocess.run(['bash',str(install)],env=env,capture_output=True,text=True)
   self.assertNotEqual(rejected.returncode,0)
   self.assertFalse(calls.exists())
 def test_scheduler_lease_uses_persisted_directory(self):
  import fcntl
  with tempfile.TemporaryDirectory() as folder:
   root=pathlib.Path(folder);script=root/'cockpit-watch-delivery.py';shutil.copyfile(m.__file__,script)
   locks=root/'locks';locks.mkdir()
   config={'token_file':str(root/'unused-token'),'telegram_chat_id':'123','hermes_bin':'/unused/hermes','mcp_url':'https://example.com/mcp','lock_dir':str(locks)}
   path=root/'cockpit-watch-config.json';path.write_text(json.dumps(config));path.chmod(0o600)
   # Holding the configured lease exits before token/network access, even when
   # the scheduler environment names a different (nonexistent) Hermes home.
   with (locks/'cockpit-watch.lock').open('a') as lease:
    fcntl.flock(lease,fcntl.LOCK_EX|fcntl.LOCK_NB)
    for env in ({'PATH':os.environ['PATH']},{'PATH':os.environ['PATH'],'HERMES_HOME':str(root/'wrong-home')}):
     result=subprocess.run([sys.executable,str(script)],env=env,capture_output=True,text=True)
     self.assertEqual(result.returncode,0,result.stderr)
     self.assertEqual(result.stdout,'')
   self.assertFalse((root/'wrong-home').exists())
   for lock_dir in ('', 'relative'):
    with self.assertRaises(m.ConfigError): m.validate_config({**config,'lock_dir':lock_dir})
 def test_no_attachment_directives(self):
  self.assertEqual(m.text_only('MEDIA:/tmp/private.pdf media:/tmp/private.pdf [[as_document]]'), 'MEDIA∶/tmp/private.pdf media∶/tmp/private.pdf [as_document]')
 def test_footer(self):
  text=m.format_batch({'events':[{'type':'chat.needs_you','host':'laptop','chat':'ck-h-a','data':{'pending':{'kind':'permission','promptId':'1234567890abcdef','options':[{'key':'1','label':'Yes'}]}}}]})
  self.assertIn('chat: laptop:ck-h-a · prompt 12345678',text)
  self.assertIn('Tap Approve in the Falaq Approvals bot',text)
 def test_kind_aware_actions_and_safe_header(self):
  for kind,action in (('permission','Tap Approve in the Falaq Approvals bot'),('plan','Tap Approve in the Falaq Approvals bot'),('question','Reply here with the number')):
   with self.subTest(kind=kind):
    row={'type':'chat.needs_you','host':'laptop','chat':'ck-h-a','data':{'pending':{'kind':kind,'promptId':'1234567890abcdef','message':'Claude needs your approval for the plan','tool':'ExitPlanMode','options':[{'key':'1','label':'Yes, and manually approve edits'}]}}}
    text=m.format_batch({'events':[row]})
    self.assertIn(action,text)
    self.assertIn('Claude needs your approval for the plan (ExitPlanMode)',text)
    self.assertIn('1. Yes, and manually approve edits',text)
    row['data']['pending']['promptId']=None
    text=m.format_batch({'events':[row]})
    self.assertIn("Open Cockpit /m — this one can't be answered from Telegram yet",text)
    self.assertNotIn('prompt unknown',text)
    self.assertNotIn(action,text)
  text=m.format_batch({'events':[{'type':'chat.needs_you','host':'laptop','chat':'ck-h-a','data':{'pending':{'kind':'permission','message':'Claude needs your permission to use Bash','tool':'Bash'}}}]})
  self.assertEqual(text.count('Bash'),1)
 def test_collapse_chat_across_nested_digests_and_keep_bound_upgrade(self):
  fallback={'type':'chat.needs_you','host':'laptop','chat':'ck-h-a','data':{'pending':{'kind':'attention','promptId':None}}}
  bound={**fallback,'chatId':'laptop:ck-h-a','data':{'pending':{'kind':'permission','promptId':'1234567890abcdef','options':[{'key':'1','label':'Yes'}]}}}
  latest={**bound,'data':{'pending':{'kind':'permission','promptId':'abcdef1234567890','options':[{'key':'1','label':'Allow once'}]}}}
  other={**fallback,'host':'mini'}
  text=m.format_batch({'events':[fallback,{'type':'digest','data':{'events':[bound,{'type':'digest','data':{'events':[latest,fallback]}}]}},other]})
  self.assertEqual(text.count('chat: laptop:ck-h-a'),1)
  self.assertEqual(text.count('chat: mini:ck-h-a'),1)
  self.assertNotIn('(×',text)
  self.assertIn('prompt abcdef12',text)
  self.assertIn('1. Allow once',text)
  self.assertNotIn('1. Yes',text)
  self.assertEqual(text.count("this one can't be answered from Telegram yet"),1)
 def test_bound_prompt_is_reset_by_cleared_before_a_new_unbound_episode(self):
  bound={'type':'chat.needs_you','host':'laptop','chat':'ck-h-a','data':{'pending':{'kind':'permission','promptId':'bash1234567890','message':'Use Bash','tool':'Bash'}}}
  cleared={**bound,'type':'chat.cleared','data':{'title':'Build API'}}
  unbound={**bound,'data':{'pending':{'kind':'permission','message':'Use Edit','tool':'Edit'}}}
  for events in ([bound,cleared,unbound], [bound,{'type':'digest','data':{'events':[cleared,{'type':'digest','data':{'events':[unbound]}}]}}]):
   with self.subTest(events=events):
    text=m.format_batch({'events':events})
    self.assertIn('Use Edit',text)
    self.assertIn("this one can't be answered from Telegram yet",text)
    self.assertNotIn('Bash',text)
    self.assertNotIn('bash1234',text)
    self.assertNotIn('Tap Approve',text)
    self.assertNotIn('no longer needs you',text)
    self.assertNotIn('(×',text)
    if events[1]['type']=='digest': self.assertLess(text.index('Cockpit digest'),text.index('Use Edit'))
 def test_last_attention_state_wins_in_order_across_nested_digests(self):
  waiting={'type':'chat.needs_you','host':'laptop','chat':'ck-h-a','data':{'pending':{'kind':'permission','promptId':'1234567890abcdef'}}}
  cleared={**waiting,'type':'chat.cleared','data':{'title':'Build API'}}
  for events in ([waiting,cleared], [{'type':'digest','data':{'events':[waiting,{'type':'digest','data':{'events':[cleared]}}]}}]):
   with self.subTest(events=events):
    text=m.format_batch({'events':events})
    self.assertIn('Build API (laptop) no longer needs you',text)
    self.assertNotIn('Tap Approve',text)
    self.assertNotIn('chat: laptop:ck-h-a',text)
 def test_local_waiting_fallback_uses_event_host(self):
  text=m.format_batch({'events':[{'type':'local.waiting','host':'mini','data':{'count':3}}]})
  self.assertIn('on mini',text)
  self.assertNotIn('laptop',text)

 def test_fallback_and_bound_upgrade_count_as_one_episode(self):
  fallback={'type':'chat.needs_you','host':'laptop','chat':'ck-h-a','data':{'pending':{'kind':'permission'}}}
  bound={**fallback,'data':{'pending':{'kind':'permission','promptId':'1234567890abcdef'}}}
  text=m.format_batch({'events':[fallback,{'type':'digest','data':{'events':[bound]}}]})
  self.assertEqual(text.count('chat: laptop:ck-h-a'),1)
  self.assertIn('Tap Approve',text)
  self.assertNotIn('(×2)',text)
  self.assertNotIn("this one can't be answered from Telegram yet",text)
 def test_cleared_suppressed_for_same_batch_waiting_and_deduplicated(self):
  cleared={'type':'chat.cleared','host':'laptop','chat':'ck-h-a','data':{'title':'Build API'}}
  waiting={**cleared,'type':'chat.needs_you','data':{'pending':{'kind':'permission'}}}
  nested={'type':'digest','data':{'events':[cleared,cleared]}}
  self.assertEqual(m.format_batch({'events':[cleared,cleared]}),'✅ Build API (laptop) no longer needs you')
  text=m.format_batch({'events':[nested,waiting]})
  self.assertNotIn('no longer needs you',text)
  self.assertIn('chat: laptop:ck-h-a',text)
 def test_all_chat_updates_share_one_block_and_keep_distinct_outputs(self):
  finished={'type':'chat.finished','host':'laptop','chat':'ck-h-a','data':{'output':'Built the API'}}
  next_finished={**finished,'data':{'output':'Tests passed'}}
  ended={**finished,'type':'chat.ended','data':{}}
  failed={**finished,'type':'queue.failed','data':{'reason':'Chat ended'}}
  other={**finished,'chat':'ck-h-b','data':{'output':'Other result'}}
  text=m.format_batch({'events':[finished,other,{'type':'digest','data':{'events':[finished,next_finished,ended,ended,failed]}}]})
  blocks=text.split('\n\n')
  group=next(block for block in blocks if 'Built the API' in block)
  self.assertIn('(×6)',group)
  self.assertIn('Tests passed',group)
  self.assertIn('ck-h-a (laptop) ended.',group)
  self.assertIn('Queued message failed for ck-h-a (laptop): Chat ended',group)
  self.assertEqual(group.count('Built the API'),1)
  self.assertEqual(group.count('ended.'),1)
  self.assertNotIn('Other result',group)
  self.assertEqual(sum('ck-h-a' in block for block in blocks),1)
 def test_mixed_waiting_finished_and_cleared_stays_one_chat_block(self):
  row={'type':'chat.needs_you','host':'laptop','chat':'ck-h-a','data':{'pending':{'kind':'permission'}}}
  finished={**row,'type':'chat.finished','data':{'output':'Done'}}
  cleared={**row,'type':'chat.cleared','data':{}}
  text=m.format_batch({'events':[row,finished,cleared]})
  self.assertEqual(len(text.split('\n\n')),1)
  self.assertIn('(×2)',text)
  self.assertIn('Done',text)
  self.assertIn('no longer needs you',text)
  self.assertNotIn("this one can't be answered from Telegram yet",text)
 def test_local_waiting_single_line_and_digest_overflow_summary(self):
  local={'type':'local.waiting','host':'laptop','data':{'count':3,'message':'3 Claude sessions on the laptop are waiting at the screen'}}
  self.assertEqual(m.format_batch({'events':[local,local]}),'⏳ 3 Claude sessions on the laptop are waiting at the screen')
  text=m.format_batch({'events':[{'type':'digest','data':{'events':[local], 'overflowEvents':[{'type':'chat.finished'}], 'overflowUnavailable':2}},local]})
  self.assertEqual(text.count('waiting at the screen'),1)
  self.assertIn('+1 more; ask me for the list.',text)
  self.assertIn('+2 more not shown; ask me for current status.',text)
  newer={**local,'data':{'count':5,'message':'5 Claude sessions on the laptop are waiting at the screen'}}
  text=m.format_batch({'events':[local,{'type':'digest','data':{'events':[newer]}}]})
  self.assertEqual(text.count('waiting at the screen'),1)
  self.assertIn('5 Claude sessions',text)
  self.assertNotIn('3 Claude sessions',text)
 def test_human_readable(self):
  wrapped='<<<UNTRUSTED_CHAT_OUTPUT chat="mini:ck-h-x">>>\nPHASE5B-OK &amp; done\n<<<END_UNTRUSTED_CHAT_OUTPUT>>>'
  text=m.format_batch({'events':[{'type':'chat.finished','host':'mini','chat':'ck-h-x','data':{'title':'<<<UNTRUSTED_CHAT_OUTPUT chat="mini:ck-h-x">>>\nLive test\n<<<END_UNTRUSTED_CHAT_OUTPUT>>>','output':wrapped}},
    {'type':'peer.online','host':'mini','data':{'peer':'laptop'}}]})
  self.assertNotIn('UNTRUSTED',text); self.assertIn('✅ Live test (mini) finished:\nPHASE5B-OK &amp; done',text); self.assertIn('laptop back online',text)
if __name__=='__main__': unittest.main()
