import pathlib,json,hashlib,base64
p=pathlib.Path(r'F:\EngineeringWorkbench-Toolchain\vs-catalog.json')
raw=p.read_bytes();d=json.loads(raw);s=d.pop('signature')
print('Signed digest:',base64.b64decode(s['signInfo']['digestValue']).hex())
prefix=raw[:raw.index(b'"signature"')].rstrip()
print('Prefix end:',repr(prefix[-50:]))
variants={'prefix':prefix,'prefix-object':prefix.rstrip(b',')+b'}','compact-ascii':json.dumps(d,ensure_ascii=True,separators=(',',':')).encode(),'compact-utf8':json.dumps(d,ensure_ascii=False,separators=(',',':')).encode()}
print('\n'.join(k+': '+hashlib.sha256(v).hexdigest() for k,v in variants.items()))
root=p.parent
[(root/('catalog-cert-'+str(i)+'.cer')).write_bytes(base64.b64decode(c)) for i,c in enumerate(s['keyInfo']['x509Data'])]
(root/'catalog-signature.json').write_text(json.dumps(s),encoding='utf-8')
channel=json.loads((root/'vs-channel.json').read_text(encoding='utf-8'))
print('Channel payload:',next(a for a in channel['channelItems'] if a['id']=='Microsoft.VisualStudio.Manifests.VisualStudio')['payloads'])
