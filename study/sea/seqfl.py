"""Every lightning flash (GOES-19 GLM) in the box during the sequences of seq.py, from 15 minutes before to the end. Usage: seqfl.py SHARD OUT"""
import sys,os,re,io,json,time,datetime as dt,numpy as np,h5py,requests,concurrent.futures as cf
shard,OUT=sys.argv[1:3]; TS=json.load(open(os.path.dirname(os.path.abspath(__file__))+'/seq-times.json'))[shard]; G='https://noaa-goes19.s3.amazonaws.com/'; S=requests.Session(); S.mount('https://',requests.adapters.HTTPAdapter(pool_maxsize=20)); mi=lambda n:dt.timedelta(minutes=n)
def rq(u,**k):
    for a in range(4):
        try:
            r=S.get(u,timeout=60,**k)
            if r.ok: return r
        except requests.RequestException: pass
        time.sleep(1+a)
    raise RuntimeError(u)
def T(k): s=re.search(r'_s(\d{4})(\d{3})(\d\d)(\d\d)(\d\d)',k).groups(); return dt.datetime(int(s[0]),1,1)+dt.timedelta(days=int(s[1])-1,hours=int(s[2]),minutes=int(s[3]),seconds=int(s[4]))
def one(q):
    try: f=h5py.File(io.BytesIO(rq(G+q).content),'r')
    except Exception: return None
    A=lambda d,n,z:float(np.ravel(d.attrs[n])[0]) if n in d.attrs else z; c=lambda d:d[:].astype(float)*A(d,'scale_factor',1)+A(d,'add_offset',0); a,o=c(f['flash_lat']),c(f['flash_lon']); k=(a>17)&(a<32.5)&(o>-99.5)&(o<-78); return a[k],o[k]
D={}
with cf.ThreadPoolExecutor(16) as ex:
    for n,t in enumerate(TS):
        t=dt.datetime.fromisoformat(t); k=set(); [k.update(re.findall(r'<Key>([^<]+)',rq(G,params={'list-type':'2','prefix':f'GLM-L2-LCFA/{h:%Y/%j/%H}/'}).text)) for h in {(t+mi(d)).replace(minute=0) for d in range(-15,246,15)}]
        k=sorted(q for q in k if t-mi(15)<=T(q)<t+mi(245)); R=[((T(q)-t).total_seconds()/60+1/6,r) for q,r in zip(k,ex.map(one,k)) if r is not None]
        D[f'f{n}']=np.concatenate([np.c_[r[0],r[1],np.full(len(r[0]),m)] for m,r in R]).astype(np.float32); print(t,len(k),'files',len(D[f'f{n}']),'flashes',flush=True)
np.savez_compressed(OUT,**D)
