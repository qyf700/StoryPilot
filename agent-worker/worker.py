import asyncio
import json
import os
import re
from urllib.parse import urlsplit
import httpx
from pydantic import BaseModel, ConfigDict, Field
from temporalio import activity
from temporalio.client import Client
from temporalio.worker import Worker
from storage import connect

class ChatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: str
    messages: list[dict] = Field(min_length=2, max_length=2)
    max_tokens: int = Field(gt=0, le=65536)
    stream: bool = False
    response_format: dict
    enable_thinking: bool | None = None

class Director:
    def __init__(self):
        self.s3, self.bucket = connect()
        base = os.environ["STORYPILOT_LLM_BASE_URL"].rstrip("/")
        target = urlsplit(base)
        if target.username or target.password or target.query or target.fragment or not (
            target.scheme=="https" or target.scheme=="http" and target.hostname in ("127.0.0.1","localhost","::1")
        ):
            raise ValueError("Invalid upstream model URL")
        self.url = base+"/chat/completions"
        self.model = os.environ["STORYPILOT_LLM_MODEL"]
        self.key = os.getenv("STORYPILOT_LLM_API_KEY")
        if not self.key and target.scheme=="https":
            raise ValueError("Missing upstream model credentials")

    @activity.defn(name="storypilot.infer")
    async def infer(self, object_key: str) -> str:
        if not re.fullmatch(r"agent/[a-f0-9-]{36}/[a-f0-9]{64}\.json",object_key):
            raise ValueError("Invalid input key")
        def load():
            with self.s3.get_object(Bucket=self.bucket,Key=object_key)["Body"] as body:
                return ChatRequest.model_validate_json(body.read(12*1024*1024+1))
        request = await asyncio.to_thread(load)
        if request.model!=self.model or request.stream or request.response_format!={"type":"json_object"}:
            raise ValueError("Unexpected model configuration")
        headers = {"Authorization":"Bearer "+self.key} if self.key else {}
        async with httpx.AsyncClient(timeout=75, follow_redirects=False) as client:
            response = await client.post(self.url, json=request.model_dump(exclude_none=True), headers=headers)
        result = response.content if response.is_success else b'{"error":"upstream request failed"}'
        if len(result)>4*1024*1024: raise ValueError("Model output exceeds limit")
        if response.is_success: json.loads(result)
        result_key = object_key+".result"
        await asyncio.to_thread(self.s3.put_object,Bucket=self.bucket,Key=result_key,Body=result,
                                Metadata={"http-status":str(response.status_code)})
        return result_key

async def main():
    client = await Client.connect(os.environ["STORYPILOT_TEMPORAL_ADDRESS"],
                                  namespace=os.getenv("STORYPILOT_TEMPORAL_NAMESPACE","default"))
    await Worker(client,task_queue="agent-python-v1",activities=[Director().infer]).run()

if __name__=="__main__":
    asyncio.run(main())
