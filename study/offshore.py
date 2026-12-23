"""Satellite and radar looking at the same storms: pairs for a radar-like picture over the deepwater Gulf.
Usage: offshore.py SHARD SHARDS OUT N   (shard "now": the last 4 hours instead, for a look at today)
Satellite: GOES-19 cloud-top temperature (10.3 um), two water vapor bands, and lightning. Radar: the national mosaic, strongest echo in the column."""
import sys,requests,re,datetime as dt,io,gzip,random,time,numpy as np,h5py,eccodes as ec,concurrent.futures as cf
shard,shards,OUT,N=sys.argv[1],int(sys.argv[2]),sys.argv[3],int(sys.argv[4])
S=requests.Session(); S.mount('https://',requests.adapters.HTTPAdapter(pool_maxsize=20)); G='https://noaa-goes19.s3.amazonaws.com/'; M='https://noaa-mrms-pds.s3.amazonaws.com/'
def rq(u,**k):
    for a in range(4):
        try:
            r=S.get(u,timeout=60,**k)
            if r.ok: return r
        except requests.RequestException: pass
        time.sleep(1+2*a)
    raise RuntimeError(u)
ls=lambda b,p: re.findall(r'<Key>([^<]+)',rq(b,params={'list-type':'2','prefix':p}).text)
now=dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)
LA=np.arange(18,31.51,.04); LO=np.arange(-98.5,-78.99,.04); la,lo=np.meshgrid(LA,LO,indexing='ij')
def scan(la,lo,x,up=12000.):  # where a cloud top 12 km above each spot appears to the satellite (this removes the tilt of its view)
    a,b,H,l0=6378137.+up,6356752.31414+up,35786023.+6378137.,np.radians(x); e2=1-b*b/a/a; p,l=np.radians(la),np.radians(lo); pc=np.arctan(b*b/a/a*np.tan(p)); rc=b/np.sqrt(1-e2*np.cos(pc)**2)
    X=H-rc*np.cos(pc)*np.cos(l-l0);Y=-rc*np.cos(pc)*np.sin(l-l0);Z=rc*np.sin(pc);return np.arctan(Z/X),np.arcsin(-Y/np.sqrt(X*X+Y*Y+Z*Z))
T=lambda k:(lambda s:dt.datetime(int(s[0]),1,1)+dt.timedelta(days=int(s[1])-1,hours=int(s[2]),minutes=int(s[3]),seconds=int(s[4])))(re.search(r'_s(\d{4})(\d{3})(\d\d)(\d\d)(\d\d)',k).groups())
def near(t,ch,maxmin=8):
    k=[]; 
    for h in {t-dt.timedelta(minutes=8),t+dt.timedelta(minutes=4)}: k+=ls(G,f'ABI-L2-CMIPC/{h:%Y/%j/%H}/OR_ABI-L2-CMIPC-M6C{ch:02d}')
    k=[q for q in set(k) if T(q)<=t+dt.timedelta(minutes=2)]; q=max(k,key=T); assert abs((T(q)-t).total_seconds())<maxmin*60; return q
def goes(key):
    f=h5py.File(io.BytesIO(rq(G+key).content)); at=lambda d,n:float(np.ravel(d.attrs[n])[0]); y,x=scan(la,lo,at(f['goes_imager_projection'],'longitude_of_projection_origin'))
    ax=lambda n:f[n][:]*at(f[n],'scale_factor')+at(f[n],'add_offset'); xs,ys=ax('x'),ax('y'); i=np.clip(np.rint((x-xs[0])/(xs[1]-xs[0])).astype(int),0,len(xs)-1); j=np.clip(np.rint((y-ys[0])/(ys[1]-ys[0])).astype(int),0,len(ys)-1)
    d=f['CMI']; v=d[:].astype(float); v[v==at(d,'_FillValue')]=np.nan; return (v*at(d,'scale_factor')+at(d,'add_offset'))[j,i]
def flashes(t):  # flash count per box in the 10 minutes up to t
    k=[]
    for h in {t-dt.timedelta(minutes=10),t}: k+=ls(G,f'GLM-L2-LCFA/{h:%Y/%j/%H}/')
    k=[q for q in set(k) if t-dt.timedelta(minutes=10)<=T(q)<t]; g=np.zeros(la.shape)
    def one(q):
        f=h5py.File(io.BytesIO(rq(G+q).content)); o=[]
        for n in('flash_lat','flash_lon'):
            d=f[n]; v=d[:].astype(float); 
            if 'scale_factor' in d.attrs: v=v*float(np.ravel(d.attrs['scale_factor'])[0])+float(np.ravel(d.attrs['add_offset'])[0])
            o.append(v)
        return o
    with cf.ThreadPoolExecutor(8) as ex:
        for a,o in ex.map(one,k): j,i=np.rint((a-18)/.04).astype(int),np.rint((o+98.5)/.04).astype(int); ok=(j>=0)&(j<la.shape[0])&(i>=0)&(i<la.shape[1]); np.add.at(g,(j[ok],i[ok]),1)
    return g,len(k)
def mosaic(t):
    k=ls(M,f'CONUS/MergedReflectivityQCComposite_00.50/{t:%Y%m%d}/MRMS_MergedReflectivityQCComposite_00.50_{t:%Y%m%d-%H}'); MT=lambda q:dt.datetime.strptime(re.search(r'(\d{8}-\d{6})',q).group(1),'%Y%m%d-%H%M%S'); q=min(k,key=lambda q:abs(MT(q)-t)); assert abs((MT(q)-t).total_seconds())<360
    h=ec.codes_new_from_message(gzip.decompress(rq(M+q).content)); v=ec.codes_get_values(h); nx,ny=ec.codes_get(h,'Ni'),ec.codes_get(h,'Nj'); la0=ec.codes_get(h,'latitudeOfFirstGridPointInDegrees'); lo0=(ec.codes_get(h,'longitudeOfFirstGridPointInDegrees')+180)%360-180; v=v.reshape(ny,nx); ec.codes_release(h)
    j=np.rint((la0-LA)/.01).astype(int); i=np.rint((LO-lo0)/.01).astype(int); mx=np.full(la.shape,-999.)
    for dj in range(-2,2):
        for di in range(-2,2): mx=np.maximum(mx,v[np.clip(j+dj,0,ny-1)][:,np.clip(i+di,0,nx-1)])
    return mx
q8=lambda a,s,o:np.clip(np.nan_to_num((a-o)*s,nan=0),0,255).astype(np.uint8); rows={k:[] for k in('t','c13','p13','c09','c08','fl','ref')}
if shard=='now':
    try: g=re.findall(r'<Key>([^<]+)',S.get(f'https://noaa-ghe-pds.s3.amazonaws.com/?list-type=2&prefix=rain_rate/{now:%Y/%m/%d}/',timeout=20).text); print('global rain estimate (GHE) today:',len(g),g[-1:])
    except Exception as e: print(e)
    k=sorted(ls(G,f'ABI-L2-CMIPC/{now:%Y/%j/%H}/OR_ABI-L2-CMIPC-M6C13'))[-1]; r=S.head(G+k); print('newest cloud picture: scan',T(k),'posted',r.headers['Last-Modified'],'now',now)
    base=now-dt.timedelta(minutes=8); times=[base-dt.timedelta(minutes=10*i) for i in range(24)][::-1]
else:
    rnd=random.Random(900+int(shard)); a=dt.datetime(2025,5,1); span=(dt.datetime(2026,12,22)-a).total_seconds(); times=(a+dt.timedelta(seconds=rnd.random()*span) for _ in range(5000))
t0=time.time()
for t in times:
    if len(rows['t'])>=N or time.time()-t0>40*60: break
    try:
        ref=mosaic(t); wet=int(((ref>=35)&(la<30.5)).sum())
        if shard!='now' and wet>=400 and len(rows['t'])%3: continue  # this round: mostly quiet and ordinary days
        fl,n=flashes(t); assert n>=20
        r=[t.isoformat(),q8(goes(near(t,13)),1.6,170),q8(goes(near(t-dt.timedelta(minutes=15),13)),1.6,170),q8(goes(near(t,9)),2.2,180),q8(goes(near(t,8)),2.5,180),np.clip(fl,0,255).astype(np.uint8),np.where(ref<=-900,0,np.where(ref<0,1,np.clip(ref*2+1,1,255))).astype(np.uint8)]
        for k,v in zip(rows,r): rows[k].append(v)
        if len(rows['t'])%10==1: print(t,'storm boxes',wet,'flashes',int(fl.sum()),f'{time.time()-t0:.0f}s',flush=True)
    except Exception as e: print(t,type(e).__name__,str(e)[:120],flush=True)
np.savez_compressed(OUT,**{k:np.stack(v) if k!='t' else np.array(v) for k,v in rows.items()}); print(len(rows['t']),'pairs')
