"""Copy committed media to S3 and restore missing files from their recorded names."""
import argparse
import contextlib
import hashlib
import json
import logging
import os
from pathlib import Path
import sqlite3
import tempfile
import time
from botocore.exceptions import ClientError
from storage import connect

def inventory(root):
    database = (root / "storypilot.sqlite").resolve().as_uri()+"?mode=ro"
    with contextlib.closing(sqlite3.connect(database, uri=True)) as db:
        db.execute("BEGIN")
        names = {r[0] for r in db.execute("SELECT filename FROM production_media")}
        for (doc,) in db.execute("SELECT doc FROM production_tasks WHERE state='succeeded' AND kind IN ('export','render','timeline-export')"):
            task = json.loads(doc)
            names.update(task.get("artifacts", {}).values())
            if task.get("filename"):
                names.add(task["filename"])
    for name in names:
        if not isinstance(name,str) or name in ("",".","..") or Path(name).name!=name or "\\" in name:
            raise ValueError("Invalid media basename in committed index")
    return sorted(names)

def copy_media(root,restore=False):
    s3,bucket=connect()
    copied=0
    directory=root/"production-media"
    if restore:
        directory.mkdir(parents=True,exist_ok=True)
    for name in inventory(root):
        path=directory/name
        if path.is_symlink():
            raise ValueError("Refusing media symlink")
        key="media/"+name
        if restore:
            if path.exists():
                continue
            obj=s3.get_object(Bucket=bucket,Key=key)
            with tempfile.NamedTemporaryFile(dir=directory,delete=False) as tmp:
                temp=Path(tmp.name)
            try:
                with obj["Body"] as body,temp.open("wb") as file:
                    while chunk := body.read(1024*1024):
                        file.write(chunk)
                with temp.open("rb") as file:
                    if hashlib.file_digest(file,"sha256").hexdigest()!=obj["Metadata"].get("sha256"):
                        raise ValueError("Media checksum mismatch for "+name)
                os.link(temp,path)
            finally:
                temp.unlink(missing_ok=True)
        else:
            try:
                head=s3.head_object(Bucket=bucket,Key=key)
            except ClientError as exc:
                if exc.response["ResponseMetadata"]["HTTPStatusCode"]!=404:
                    raise
                head=None
            with path.open("rb") as file:
                digest=hashlib.file_digest(file,"sha256").hexdigest()
                if head:
                    if head["Metadata"].get("sha256")!=digest:
                        raise ValueError("Immutable media conflict for "+name)
                    continue
                file.seek(0)
                s3.put_object(Bucket=bucket,Key=key,Body=file,IfNoneMatch="*",Metadata={"sha256":digest})
        copied+=1
    return copied

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("mode",choices=["publish","watch","restore"])
    parser.add_argument("directory",type=Path)
    args=parser.parse_args()
    while True:
        try:
            print("media files transferred:",copy_media(args.directory,args.mode=="restore"),flush=True)
        except Exception:
            if args.mode!="watch":
                raise
            logging.exception("Media archive pass failed")
        if args.mode!="watch":
            break
        time.sleep(300)
