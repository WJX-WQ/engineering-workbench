"""Prepare isolated Windows build dependencies from Microsoft/Rust official archives.

This development-only helper performs content extraction, never runs MSI, changes
machine ACLs, updates PATH persistently or touches any application ledger.
"""
from __future__ import annotations
import argparse, base64, concurrent.futures, hashlib, json, os, pathlib, re, shutil, subprocess, tomllib, urllib.parse, zipfile
ROOT = pathlib.Path(r"F:\EngineeringWorkbench-Toolchain")
CURL = r"C:\Windows\System32\curl.exe"

def hash_file(path, algorithm="sha256"):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm).hexdigest()

def fetch(url, path, expected=None, algorithm="sha256"):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and (expected is None or hash_file(path, algorithm).lower() == expected.lower()): return path
    subprocess.run([CURL,"--fail","--location","--retry","2","--connect-timeout","20","--max-time","900","--speed-limit","1024","--speed-time","60","--silent","--show-error","--output",str(path),url],check=True)
    if expected and hash_file(path,algorithm).lower()!=expected.lower(): raise RuntimeError(f"Hash mismatch: {path.name}")
    return path

def catalog():
    # Official VS bootstrapper --layout completed successfully and its ManifestVerifier
    # authenticated this exact catalog on 2026-12-05 (dd_setup_20261205113722.log).
    # Pin those verified bytes because the CDN response differs from channel size/hash.
    layout = ROOT/"vs-layout"/"Catalog.json"
    verified = "d1d8109899558618035724949673f69f8c1b5704f542a2e76f31d87e425d5710"
    if layout.exists():
        if hash_file(layout) != verified: raise RuntimeError("Verified VS layout catalog changed")
        return json.loads(layout.read_text(encoding="utf-8"))
    channel=json.loads((ROOT/"vs-channel.json").read_text(encoding="utf-8"))
    item=next(p for p in channel["channelItems"] if p["id"]=="Microsoft.VisualStudio.Manifests.VisualStudio")["payloads"][0]
    path=fetch(item["url"],ROOT/"vs-catalog.json",item["sha256"])
    return json.loads(path.read_text(encoding="utf-8"))

def extract(archive,destination,vsix=False):
    with zipfile.ZipFile(archive) as bundle:
        for member in bundle.infolist():
            name=urllib.parse.unquote(member.filename).replace("\\","/")
            if vsix:
                if not name.startswith("Contents/"):continue
                name=name[len("Contents/"):]
            parts=pathlib.PurePosixPath(name).parts
            if not name or member.is_dir():continue
            if pathlib.PurePosixPath(name).is_absolute() or ".." in parts or any(":" in p for p in parts): raise RuntimeError("Unexpected archive path")
            target=destination.joinpath(*parts);target.parent.mkdir(parents=True,exist_ok=True)
            with bundle.open(member) as source,target.open("wb") as output:shutil.copyfileobj(source,output)

def inspect():
    data=catalog()
    for p in data["packages"]:
        name=p["id"]
        if name.startswith("Microsoft.VC.14.44") and any(s in name for s in ["Tools.HostX64.TargetX64","CRT.Headers","CRT.x64.Desktop","Redist.14.Latest"]):
            print(json.dumps({k:p.get(k) for k in ["id","version","type","chip","language"]},ensure_ascii=False),sum(x.get("size",0) for x in p.get("payloads",[])),flush=True)

def msvc():
    data=catalog();selected=[]
    for p in data["packages"]:
        name=p["id"]
        if name in {"Microsoft.VC.14.44.17.14."+suffix for suffix in ["CRT.Headers.base","CRT.x64.Desktop.base","CRT.x64.Store.base","Tools.HostX64.TargetX64.base","Tools.HostX64.TargetX64.Res.base"]} and p.get("type")=="Vsix":
            if p.get("language") not in [None,"en-US","en-us"]:continue
            selected.append(p)
    if not selected:raise RuntimeError("Expected pinned MSVC v14.44 package set is unavailable")
    def install(p):
        print("MSVC:",p["id"],flush=True)
        for payload in p.get("payloads",[]):
            identity=p['id']+",version="+p['version']+(",chip="+p['chip'] if p.get('chip') else "")+(",language="+p['language'] if p.get('language') else "")
            local=ROOT/"vs-layout"/identity/pathlib.PureWindowsPath(payload["fileName"]).name
            if not local.exists() and len(p.get("payloads",[]))==1:
                # Official --layout normalizes single VSIX payloads to payload.vsix.
                local=ROOT/"vs-layout"/identity/"payload.vsix"
            if local.exists():
                if hash_file(local).lower()!=payload['sha256'].lower():raise RuntimeError('Layout payload hash mismatch: '+p['id'])
                path=local
            else:
                path=fetch(payload["url"],ROOT/"archives"/(p["id"]+"-"+pathlib.PureWindowsPath(payload["fileName"]).name),payload["sha256"])
            extract(path,ROOT/"native",vsix=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:list(pool.map(install,selected))
    print("MSVC archives extracted",flush=True)

def sdk():
    version="10.0.26100.7705"
    for package in ["microsoft.windows.sdk.cpp","microsoft.windows.sdk.cpp.x64"]:
        base=f"https://api.nuget.org/v3-flatcontainer/{package}/{version}/{package}.{version}.nupkg"
        import xml.etree.ElementTree as ET
        metadata=f"https://www.nuget.org/api/v2/Packages(Id='{package}',Version='{version}')"
        xml=fetch(metadata,ROOT/"archives"/(package+".metadata.xml"))
        element=ET.fromstring(xml.read_bytes())
        checksum=element.find('.//{http://schemas.microsoft.com/ado/2007/08/dataservices}PackageHash').text
        path=fetch(base,ROOT/"archives"/(package+".nupkg"),base64.b64decode(checksum).hex(),"sha512")
        extract(path,ROOT/"sdk")
        print("SDK:",package,"extracted",flush=True)

def rust_cache():
    manifest=tomllib.loads((ROOT/"rust-stable.toml").read_text(encoding="utf-8"))
    def component(name):
        item=manifest["pkg"][name]["target"]["x86_64-pc-windows-msvc"]
        print("Rust:",name,item["xz_url"],flush=True)
        fetch(item["xz_url"],ROOT/"rustup"/"downloads"/item["xz_hash"],item["xz_hash"])
        print("Rust:",name,"verified",flush=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:list(pool.map(component,["cargo","rustc","rust-std"]))
    print("Official Rust components cached",flush=True)

if __name__=="__main__":
    parser=argparse.ArgumentParser();parser.add_argument("action",choices=["inspect","msvc","sdk","rust-cache"]);args=parser.parse_args()
    {"inspect":inspect,"msvc":msvc,"sdk":sdk,"rust-cache":rust_cache}[args.action]()
