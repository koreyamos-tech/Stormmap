"""The app's own scripts/storms.py run as of 13:50Z on every study day, read at every study spot. Usage: uh_all.py SHARD SHARDS OUT"""
import sys,json,base64,gzip,csv,glob,math,subprocess,os,time
k,n,out=int(sys.argv[1]),int(sys.argv[2]),sys.argv[3]; D={}
for f in glob.glob('parts/part-*.csv.gz'):
    for r in csv.DictReader(gzip.open(f,'rt')): D.setdefault(r['day'],[]).append((r['lat'],r['lon']))
rows=[]; t=time.time()
for day in sorted(D)[k::n]:
    p=f'/tmp/s{k}.json'
    if os.path.exists(p): os.remove(p)
    q=subprocess.run(['python3','scripts/storms.py',p,day+'T13:50:00'],capture_output=True,text=True)
    if q.returncode: print(day,(q.stderr or q.stdout).strip()[-160:],flush=True); continue
    S=json.load(open(p)); b=base64.b64decode(S['uh'])
    if S['run'][11:13]!='12': print(day,'used',S['run'],S['hours'],flush=True)
    for la,lo in D[day]:
        y=round((float(la)-S['la0'])/S['d']);x=round((float(lo)-S['lo0'])/S['d']); rows.append((day,la,lo,round(math.exp(b[y*S['nx']+x]/40)-1,2)))
with gzip.open(out,'wt',newline='') as f: csv.writer(f).writerows(rows)
print(len(rows),'spots',round(time.time()-t),'s')
