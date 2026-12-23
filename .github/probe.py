from http.server import BaseHTTPRequestHandler,HTTPServer
from pathlib import Path
import os,sys,subprocess,threading,json,time,shlex
base=Path(__file__).parent.resolve()
ckv=Path.cwd()/'.claude/skills/verify-cockpit/scripts/ckv'
delay=int(sys.argv[1])
class Stub(BaseHTTPRequestHandler):
 def log_message(self,*a): pass
 def do_GET(self):
  self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers();self.wfile.write(b'{"models":[],"data":[]}')
 def do_POST(self):
  data=self.rfile.read(int(self.headers.get('Content-Length',0)))
  i=len(calls)
  calls.append(self.path)
  item={'type':'message','role':'assistant','id':'msg_'+str(i),'content':[{'type':'output_text','text':'Verified fixture '+str(i+1)}]}
  rid='resp_'+str(i)
  events=[{'type':'response.created','response':{'id':rid}}, {'type':'response.output_item.done','item':item,'output_index':0}, {'type':'response.completed','response':{'id':rid,'status':'completed','output':[]}}]
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.end_headers()
  for e in events:self.wfile.write(('data: '+json.dumps(e)+'\n\n').encode())
calls=[]
s=HTTPServer(('127.0.0.1',0),Stub)
threading.Thread(target=s.serve_forever,daemon=True).start()
r=subprocess.check_output([ckv,'launch'],text=True,env=dict(os.environ,CKV_CHAT_CMD='"$HOME/cli.sh"'))
print(r,flush=True)
params=dict(a.split('=',1) for a in r.splitlines() if '=' in a)
d=Path(params['RUN'])
try:
 (d/'home/.codex').mkdir(exist_ok=True)
 (d/'home/.codex/config.toml').write_text(f"""model_provider="hookprobe"
[model_providers.hookprobe]
name="hookprobe"
base_url="http://127.0.0.1:{s.server_port}/v1"
wire_api="responses"
requires_openai_auth=false
""" + (f"""
[mcp_servers.slow_fixture]
command="/bin/sleep"
args=["{delay}"]
startup_timeout_sec={delay+12}
""" if delay else ''))
 cli=d/'home/cli.sh'
 cli.write_text('#!/bin/sh\nexec CKV_PATH --config check_for_update_on_startup=false --sandbox workspace-write --model gpt-6.3-astra --config model_reasoning_effort=medium --add-dir "$HOME"\n')
 cli.write_text(cli.read_text().replace('CKV_PATH',shlex.quote(os.environ['CKV_CODEX'])))
 cli.chmod(0o755)
 subprocess.run(['node',base/'api.cjs'],cwd=d,env=dict(os.environ,NODE_PATH=''),timeout=180,check=True)
 ts=[]; messages=[]
 for f in (d/'home/.codex/sessions').rglob('*.jsonl'):
  for line in open(f):
   j=json.loads(line)
   if j['type']=='event_msg' and j['payload'].get('item',{}).get('type')=='UserMessage' and j['payload']['type']=='item_completed':
    messages.append(''.join(x['text'] for x in j['payload']['item']['content'] if x['type']=='text'))
   if j['type']=='event_msg' and j['payload']['type'] in ['task_started','task_complete']:ts.append(j['payload']['type'])
 print('turns',ts,'requests',len(calls),flush=True)
 assert ts==['task_started','task_complete']*7
 assert sorted(t.strip() for t in messages)==sorted(['First line\nSecond line',('Review this example. '*76).strip(),'Reply SUNRISE','This sentence wraps across a terminal line. '*11+'SUNSET','fix bug','one\ntwo','x'*1596]), [(len(t),t[:25]) for t in messages]
 print('All seven submitted messages verified')
finally:
 for n in (d/'state').glob('chats.json'):
  for c in json.load(open(n)):
   p=subprocess.run(['tmux','-L','ckv','capture-pane','-p','-t','='+c['name']+':0'],env=dict(os.environ,TMUX_TMPDIR=str(d/'tmux')),capture_output=True,text=True)
   print('last screen',c.get('promptUndeliveredReason'),p.stdout.strip()[-210:])
 if (d/'state/error.log').exists():print((d/'state/error.log').read_text()[-240:])
 subprocess.run([ckv,'cleanup',d])
