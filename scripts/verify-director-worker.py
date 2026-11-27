"""Cross-language test using the Temporal local test server, local S3 emulator and a counted model fixture."""
import asyncio
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import uuid
import boto3
import httpx
from temporalio.testing import WorkflowEnvironment

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/"agent-worker"))
from media_archive import copy_media

def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        return sock.getsockname()[1]

async def wait_port(number,process):
    for _ in range(200):
        if process.poll() is not None:
            raise RuntimeError("Service stopped before startup")
        try:
            _,writer=await asyncio.open_connection("127.0.0.1",number)
            writer.close()
            await writer.wait_closed()
            return
        except OSError:
            await asyncio.sleep(.15)
    raise RuntimeError("Service startup timed out")

async def main():
    vendor_calls=[]
    class Model(BaseHTTPRequestHandler):
        def do_POST(self):
            data=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            vendor_calls.append(data)
            answer={"choices":[{"message":{"content":json.dumps({"tool":"finish","args":{"decision":"clarify"}})}}]}
            body=json.dumps(answer).encode()
            self.send_response(200)
            self.send_header("Content-Length",str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self,*_):
            pass
    jar=ROOT/"orchestration/target/storypilot-orchestration-1.0.0.jar"
    if not jar.exists(): raise RuntimeError("Build orchestration/pom.xml first")
    server=ThreadingHTTPServer(("127.0.0.1",0),Model)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    try:
        async with await WorkflowEnvironment.start_local() as temporal:
            with contextlib.ExitStack() as processes,tempfile.TemporaryDirectory() as d:
                folder=Path(d);s3port=port();bridgeport=47833
                def launch(cmd,environment):
                    p=subprocess.Popen(cmd,env=environment)
                    def stop():
                        p.terminate()
                        try:p.wait(6)
                        except subprocess.TimeoutExpired:p.kill();p.wait()
                    processes.callback(stop)
                    return p
                moto=launch([str(Path(sys.executable).parent/"moto_server"),"-p",str(s3port)],os.environ.copy())
                await wait_port(s3port,moto)
                env=dict(os.environ, AWS_ACCESS_KEY_ID="test",AWS_SECRET_ACCESS_KEY="test",AWS_REGION="us-east-1",
                         STORYPILOT_S3_ENDPOINT=f"http://127.0.0.1:{s3port}",STORYPILOT_S3_BUCKET="storypilot-test",
                         STORYPILOT_TEMPORAL_ADDRESS=temporal.client.service_client.config.target_host,
                         STORYPILOT_AGENT_KEY=uuid.uuid4().hex,SERVER_PORT=str(bridgeport),SERVER_ADDRESS="127.0.0.1",
                         STORYPILOT_LLM_BASE_URL=f"http://127.0.0.1:{server.server_port}/v1",STORYPILOT_LLM_MODEL="fixture",
                         NO_PROXY="127.0.0.1,localhost",no_proxy="127.0.0.1,localhost")
                for name in list(env):
                    if name.lower() in {"http_proxy","https_proxy","all_proxy"}: env.pop(name)
                os.environ.update({k:env[k] for k in ("AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_REGION","STORYPILOT_S3_ENDPOINT","STORYPILOT_S3_BUCKET","NO_PROXY","no_proxy")})
                s3=boto3.client("s3",endpoint_url=env["STORYPILOT_S3_ENDPOINT"]);s3.create_bucket(Bucket=env["STORYPILOT_S3_BUCKET"])
                agent=launch([sys.executable,str(ROOT/"agent-worker/worker.py")],env)
                bridge=launch(["java","-jar",str(jar)],env)
                await wait_port(bridgeport,bridge)
                payload={"model":"fixture","messages":[{"role":"system","content":"test"},{"role":"user","content":"test"}],
                         "stream":False,"response_format":{"type":"json_object"},"max_tokens":200}
                headers={"Authorization":"Bearer "+env["STORYPILOT_AGENT_KEY"],"Idempotency-Key":str(uuid.uuid4())}
                async with httpx.AsyncClient(trust_env=False,timeout=60) as browser:
                    url=f"http://127.0.0.1:{bridgeport}/v1/chat/completions"
                    ready=await browser.get(f"http://127.0.0.1:{bridgeport}/internal/readiness",headers=headers)
                    assert ready.status_code==200,ready.text
                    assert (await browser.post(url,json=payload)).status_code==401
                    for _ in range(2):
                        r=await browser.post(url,json=payload,headers=headers)
                        assert r.status_code==200,(r.status_code,r.text)
                        assert json.loads(r.json()["choices"][0]["message"]["content"])["tool"]=="finish"
                    payload["max_tokens"]=180
                    assert (await browser.post(url,json=payload,headers=headers)).status_code==409
                assert len(vendor_calls)==1 and agent.poll() is None
                env["STORYPILOT_AGENT_ORIGIN"]=f"http://127.0.0.1:{bridgeport}"
                script = """import {createModel} from './src/model.mjs';
                    const model=createModel();const id=crypto.randomUUID();
                    for (let i=0;i<2;i++) {const answer=await model.generate('director',{type:'revision_agent'},200,[],id);
                    if(answer.tool!=='finish')throw Error('unexpected director result');}"""
                node=await asyncio.create_subprocess_exec("node","--input-type=module","-e",script,cwd=ROOT,env=env)
                assert await node.wait()==0 and len(vendor_calls)==2
                db=sqlite3.connect(folder/"storypilot.sqlite")
                db.executescript("CREATE TABLE production_media(filename); CREATE TABLE production_tasks(kind,state,doc);")
                db.execute("INSERT INTO production_media VALUES ('shot.mp4')")
                db.execute("INSERT INTO production_tasks VALUES ('timeline-export','succeeded',?)",(json.dumps({"artifacts":{"srt":"film.srt"}}),))
                db.commit();db.close()
                media=folder/"production-media";media.mkdir()
                (media/"shot.mp4").write_bytes(b"source");(media/"film.srt").write_text("fixture")
                assert copy_media(folder)==2 and copy_media(folder)==0
                (media/"film.srt").unlink()
                assert copy_media(folder,restore=True)==1 and (media/"film.srt").read_text()=="fixture"
                print("PASS Java workflow -> Python activity -> one model call across replay; changed payload rejected; S3 media publish and restore",flush=True)
    finally:
        server.shutdown();server.server_close()
if __name__=="__main__":
    asyncio.run(main())
