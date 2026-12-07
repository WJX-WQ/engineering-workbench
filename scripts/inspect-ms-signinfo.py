import pathlib,json,hashlib,itertools,base64
raw=pathlib.Path(r'F:\EngineeringWorkbench-Toolchain\vs-catalog.json').read_text(encoding='utf-8');s=json.loads(raw)['signature'];d=s['signInfo'];target='cf6a2fc5eaf4f030c9bc315921037606d476ec95715ddea14bf086b03c7c54e2'
values=[]
for keys in itertools.permutations(d):
 obj={k:d[k] for k in keys}
 for indent in [None,0,2,4,'\t']:
  for separators in [(',',':'),(', ',': '),(',',': ')]:
   value=json.dumps(obj,indent=indent,separators=separators)
   for encoding in ['utf-8','utf-16le','utf-16be']:
    for newline in [value,value.replace('\n','\r\n')]:
     v=newline.encode(encoding)
     if hashlib.sha256(v).hexdigest()==target:print('MATCH',repr(newline),encoding);raise SystemExit
for items in itertools.permutations(d.values()):
 for joiner in ['',',',';',':','\n','\r\n','|',' ']:
  for encoding in ['utf-8','utf-16le','utf-16be']:
   v=joiner.join(items).encode(encoding)
   if hashlib.sha256(v).hexdigest()==target:print('MATCH',items,repr(joiner),encoding);raise SystemExit
print('No serialization match')
