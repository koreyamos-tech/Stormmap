"""Four-hour sequences for timing storms offshore: the live storm picture every 10 minutes and radar's own view every 5, where radar sees well too.
Usage: seq.py SHARD OUT N   Run from a checkout of main (uses scripts/sea_core.py and its model); used-days.txt keeps the model's training days out."""
import sys,os,re,io,gzip,random,time,datetime as dt,numpy as np,h5py,requests,json,concurrent.futures as cf,eccodes as ec
sys.path.insert(0,'scripts'); import sea_core as sc
shard,OUT,N=int(sys.argv[1]),sys.argv[2],int(sys.argv[3]); here=os.path.dirname(os.path.abspath(__file__)); USED=set(open(here+'/used-days.txt').read().split()); water=np.load(here+'/water.npy'); model=dict(np.load('scripts/sea-model.npz'))
S=requests.Session(); S.mount('https://',requests.adapters.HTTPAdapter(pool_maxsize=24)); G='https://noaa-goes19.s3.amazonaws.com/'; M='https://noaa-mrms-pds.s3.amazonaws.com/'; mi=lambda n:dt.timedelta(minutes=n)
def rq(u,**k):
    for a in range(4):
        try:
            r=S.get(u,timeout=60,**k)
            if r.ok: return r
        except requests.RequestException: pass
        time.sleep(1+2*a)
    raise RuntimeError(u)
LS={}
def ls(b,p):
    if (b,p) not in LS: LS[b,p]=re.findall(r'<Key>([^<]+)',rq(b,params={'list-type':'2','prefix':p}).text)
    return LS[b,p]
def T(k): s=re.search(r'_s(\d{4})(\d{3})(\d\d)(\d\d)(\d\d)',k).groups(); return dt.datetime(int(s[0]),1,1)+dt.timedelta(days=int(s[1])-1,hours=int(s[2]),minutes=int(s[3]),seconds=int(s[4]))
def near(t,ch):
    k=[]
    for h in sorted({(t+mi(d)).replace(minute=0) for d in(-8,4)}): k+=ls(G,f'ABI-L2-CMIPC/{h:%Y/%j/%H}/OR_ABI-L2-CMIPC-M6C{ch:02d}')
    q=min(k,key=lambda q:abs(T(q)-t)); assert abs((T(q)-t).total_seconds())<360,'no picture'; return q
at=lambda d,n:float(np.ravel(d.attrs[n])[0])
def band(key):
    f=h5py.File(io.BytesIO(rq(G+key).content),'r'); y,x=sc.scan(at(f['goes_imager_projection'],'longitude_of_projection_origin')); ax=lambda n:f[n][:]*at(f[n],'scale_factor')+at(f[n],'add_offset'); xs,ys=ax('x'),ax('y')
    i,j=np.rint((x-xs[0])/(xs[1]-xs[0])).astype(int),np.rint((y-ys[0])/(ys[1]-ys[0])).astype(int); d=f['CMI']; v=d[:].astype(float); v[v==at(d,'_FillValue')]=np.nan; v=(v*at(d,'scale_factor')+at(d,'add_offset'))[np.clip(j,0,len(ys)-1),np.clip(i,0,len(xs)-1)]
    assert np.isnan(v).mean()<.02,'hole'; return np.where(np.isnan(v),290.,v).astype(np.float32)
def flash(q):
    f=h5py.File(io.BytesIO(rq(G+q).content),'r'); c=lambda d:d[:].astype(float)*(at(d,'scale_factor') if 'scale_factor' in d.attrs else 1)+(at(d,'add_offset') if 'add_offset' in d.attrs else 0); a,o=c(f['flash_lat']),c(f['flash_lon'])
    j,i=np.rint((a-sc.LA0)/sc.D).astype(int),np.rint((o-sc.LO0)/sc.D).astype(int); ok=(j>=0)&(j<sc.NY)&(i>=0)&(i<sc.NX); return j[ok],i[ok]
MT=lambda q:dt.datetime.strptime(re.search(r'(\d{8}-\d{6})',q).group(1),'%Y%m%d-%H%M%S')
def mosaic(t):  # 0 radar can't see or no echo, else dBZ+1 for 15 dBZ and up
    k=ls(M,f'CONUS/MergedReflectivityQCComposite_00.50/{t:%Y%m%d}/MRMS_MergedReflectivityQCComposite_00.50_{t:%Y%m%d-%H}'); q=min(k,key=lambda q:abs(MT(q)-t)); assert abs((MT(q)-t).total_seconds())<240,'no mosaic'
    h=ec.codes_new_from_message(gzip.decompress(rq(M+q).content)); v=ec.codes_get_values(h); nx,ny=ec.codes_get(h,'Ni'),ec.codes_get(h,'Nj'); la0=ec.codes_get(h,'latitudeOfFirstGridPointInDegrees'); lo0=(ec.codes_get(h,'longitudeOfFirstGridPointInDegrees')+180)%360-180; v=v.reshape(ny,nx); ec.codes_release(h)
    j=np.rint((la0-sc.LA)/.01).astype(int); i=np.rint((sc.LO-lo0)/.01).astype(int); mx=np.full(sc.la.shape,-999.)
    for dj in range(-2,2):
        for di in range(-2,2): mx=np.maximum(mx,v[np.clip(j+dj,0,ny-1)][:,np.clip(i+di,0,nx-1)])
    return np.where(mx<15,0,np.clip(mx+1,1,90)).astype(np.uint8)
def winds(t):  # 850, 700 and 500 mb wind on a 1.5 degree grid, for the hour the sequence is an hour in (GFS as it was forecast)
    A,O=np.meshgrid(np.arange(18,31.6,1.5),np.arange(-98.5,-78.9,1.5),indexing='ij'); out=np.full(A.shape+(3,2),np.nan); hr=(t+mi(30)).replace(minute=0); L=(850,700,500); P=list(zip(A.ravel(),O.ravel()))
    for s in range(0,len(P),50):
        j=rq('https://historical-forecast-api.open-meteo.com/v1/forecast',params=dict(latitude=','.join(f'{p[0]:.2f}' for p in P[s:s+50]),longitude=','.join(f'{p[1]:.2f}' for p in P[s:s+50]),hourly=','.join(f'wind_{x}_{l}hPa' for l in L for x in('speed','direction')),models='gfs_global',wind_speed_unit='kmh',timezone='GMT',start_hour=f'{hr:%Y-%m-%dT%H:%M}',end_hour=f'{hr:%Y-%m-%dT%H:%M}')).json()
        for k,p in enumerate(j if isinstance(j,list) else [j]):
            for q,l in enumerate(L):
                sp,dr=p['hourly'][f'wind_speed_{l}hPa'][0],p['hourly'][f'wind_direction_{l}hPa'][0]
                if sp is not None and dr is not None: a=np.radians(dr+180); out[np.unravel_index(s+k,A.shape)+(q,)]=sp*np.sin(a),sp*np.cos(a)
        time.sleep(3)
    return out
sites=np.array([[a,b] for i,a,b in json.load(open('data/nexrad.json'))['sites'] if 22<a<34 and -101<b<-77]); dist=np.min([np.hypot((sc.la-a)*111.2,(sc.lo-b)*111.2*np.cos(np.radians(sc.la))) for a,b in sites],0); sea=water&(dist<170)&(sc.la<30.8)
rnd=random.Random(4100+shard); a=dt.datetime(2025,5,1); span=int((dt.datetime(2026,12,22)-a).total_seconds()//600); R={k:[] for k in('t','z','c13','ref','wind')}; t0=time.time(); tried=0; pool=cf.ThreadPoolExecutor(12); procs=cf.ProcessPoolExecutor(4)
while len(R['t'])<N and time.time()-t0<100*60 and tried<4000:
    t=a+mi(10*rnd.randrange(span)); tried+=1
    if {f'{t:%Y-%m-%d}',f'{t+mi(240):%Y-%m-%d}'}&USED: continue
    LS.clear()
    try:
        wet=int(((mosaic(t+mi(90))>=36)&sea).sum())
        if wet<120 and not(rnd.random()<.04): continue
        ref=np.stack(list(procs.map(mosaic,[t+mi(5*i) for i in range(49)]))); tm=[t+mi(10*i) for i in range(25)]
        K={}; [K.__setitem__((ch,x),near(x,ch)) for ch in(13,9,8) for x in tm]; [K.__setitem__((130,x),near(x-mi(15),13)) for x in tm]; keys=sorted(set(K.values())); B=dict(zip(keys,pool.map(band,keys)))
        fk=[]; [fk.extend(ls(G,f'GLM-L2-LCFA/{h:%Y/%j/%H}/')) for h in sorted({(t+mi(d)).replace(minute=0) for d in range(-10,241,10)})]; fk=sorted({q for q in fk if t-mi(12)<=T(q)<t+mi(250)}); F=list(zip([T(q) for q in fk],pool.map(flash,fk))); z=[]
        for x in tm:
            e=T(K[13,x]); g=np.zeros(sc.la.shape); [np.add.at(g,ji,1) for q,ji in F if e-mi(10)<=q<e]; z.append(np.rint(sc.picture(model,B[K[13,x]],B[K[130,x]],B[K[9,x]],B[K[8,x]],g)).astype(np.uint8))
        try: w=winds(t+mi(60))
        except Exception as e: print('winds',type(e).__name__,str(e)[:200]); w=np.full((10,14,3,2),np.nan)
        z=np.stack(z); z[z<4]=0; c=np.stack([np.clip((B[K[13,x]][::2,::2]-180)*2,0,255) for x in tm]).astype(np.uint8); r=dict(t=t.isoformat(),z=z,c13=c,ref=ref,wind=w.astype(np.float32)); [R[k].append(v) for k,v in r.items()]
        print(t,'wet',wet,'strong boxes',int((z>=10).sum()/25),f'{time.time()-t0:.0f}s tried {tried}',flush=True)
    except Exception as e: print(t,type(e).__name__,str(e)[:120],flush=True)
np.savez_compressed(OUT,**{k:np.stack(v) if k!='t' else np.array(v) for k,v in R.items()}); print(len(R['t']),'sequences,',os.path.getsize(OUT)>>20,'MB')
