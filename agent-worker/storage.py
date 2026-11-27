import os
import boto3
from botocore.config import Config

def connect():
    return boto3.client("s3", endpoint_url=os.getenv("STORYPILOT_S3_ENDPOINT") or None,
                        region_name=os.getenv("AWS_REGION", "us-east-1"),
                        config=Config(s3={"addressing_style": "path"})), os.environ["STORYPILOT_S3_BUCKET"]
