import pathlib,json,base64,hashlib,itertools
p=pathlib.Path(r'F:\EngineeringWorkbench-Toolchain\vs-catalog.json');raw=p.read_bytes();s=json.loads(raw)['signature'];target='cf6a2fc5eaf4f030c9bc315921037606d476ec95715ddea14bf086b03c7c54e2'
start=raw.index(b'"signInfo"');end=raw.index(b'"signatureValue"',start);segment=raw[start:end].rstrip().rstrip(b',')
for prefix in [b'',b'\t\t\t',b'\t\t\t\t',b'{',b'\n',b'\r\n']:
 for item in [segment,segment[segment.index(b'{'):],json.dumps(s['signInfo'],separators=(',',':')).encode(),json.dumps(s['signInfo']).encode(),base64.b64decode(s['signInfo']['digestValue']),s['signInfo']['digestValue'].encode()]:
  for item in [item,item.replace(b'\r\n',b'\n'),item.replace(b'\n',b'\r\n')]:
   for suffix in [b'',b',',b'}',b'\n',b'\r\n']:
    value=prefix+item+suffix
    if hashlib.sha256(value).hexdigest()==target:print('MATCH:',repr(value));raise SystemExit(0)
print('No raw JSON match')
