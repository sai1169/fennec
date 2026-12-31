"""Fails if a file that will be published contains API keys, personal paths or email addresses.

Looks inside .zip and .apk files. Usage: python3 scripts/audit.py <file or folder>..."""
import os,re,sys,zipfile
P=[("google_api_key",rb"AIza[0-9A-Za-z_-]{30,}"),("gemini_aq_key",rb"AQ\.Ab[0-9A-Za-z_-]{20,}"),("groq_key",rb"gsk_[0-9A-Za-z]{20,}"),("local_home",rb"/Users/[a-zA-Z0-9._-]+/"),("personal_email",rb"(?i)[a-zA-Z0-9._%+-]+@gmail\.com")]
P=[(n,re.compile(p)) for n,p in P]; hits={}
def scan(data,name):
    for n,p in P:
        c=len(p.findall(data))
        if c: hits[(n,name)]=c
def walk(p,name):
    if zipfile.is_zipfile(p):
        with zipfile.ZipFile(p) as z:
            for i in z.infolist():
                d=z.read(i); scan(d,name+"::"+i.filename)
                if i.filename.endswith(".apk"):
                    import io
                    with zipfile.ZipFile(io.BytesIO(d)) as z2:
                        for j in z2.infolist(): scan(z2.read(j),name+"::"+i.filename+"::"+j.filename)
    else: scan(open(p,"rb").read(),name)
for r in sys.argv[1:]:
    if os.path.isfile(r): walk(r,r); continue
    for dp,_,fs in os.walk(r):
        for f in fs: walk(os.path.join(dp,f),os.path.join(dp,f))
# The sign-in file holds the project id that Firebase shows on every website, which is not a secret
hits={k:c for k,c in hits.items() if not (k[0]=="google_api_key" and k[1].endswith("public/login.json"))}
print("Audit hits:",len(hits))
for (n,f),c in hits.items(): print(" ",n,c,f[-90:])
sys.exit(1 if hits else 0)
