"""What free sources show storms over the deepwater Gulf? Saves the last day of satellite rain rate and radar mosaic for the Gulf box."""
import requests,re,datetime as dt,io,gzip,numpy as np,h5py,eccodes as ec,concurrent.futures as cf
S=requests.Session(); G='https://noaa-goes19.s3.amazonaws.com/'; M='https://noaa-mrms-pds.s3.amazonaws.com/'
def ls(b,p,d='',after=''): 
    t=S.get(b,params={'list-type':'2','prefix':p,**({'delimiter':d} if d else {}),**({'start-after':after} if after else {})},timeout=30).text; return re.findall(r'<Key>([^<]+)',t),re.findall(r'<CommonPrefixes><Prefix>([^<]+)',t)
now=dt.datetime.now(dt.timezone.utc).replace(tzinfo=None); print('now',now)
pr=ls(G,'','/')[1]; print('goes19:',[p for p in pr if re.search('RR|QPE|CMIPF|ACHA|MCMIPC|LCFA|GREM',p)])
for b in ('https://noaa-nesdis-gremlin-pds.s3.amazonaws.com/','https://noaa-nesdis-ncei-ops.s3.amazonaws.com/','https://noaa-enterprise-topaz-pds.s3.amazonaws.com/','https://noaa-ghe-pds.s3.amazonaws.com/','https://noaa-goes19.s3.amazonaws.com/ABI-L2-ERR'):
    try: r=S.get(b,timeout=15); print(b,r.status_code,re.findall(r'<Key>([^<]+)',r.text)[-2:])
    except Exception as e: print(b,type(e).__name__)
print('mrms:',[p for p in ls(M,'CONUS/','/')[1] if re.search('Composite|PrecipRate|MultiSensor|RadarQualityIndex|SeamlessHSR',p)])
hrs=[now-dt.timedelta(hours=h) for h in range(25)]; keys=[]
for h in hrs: keys+=ls(G,f'ABI-L2-RRQPEF/{h:%Y/%j/%H}/')[0]
keys.sort(); print(len(keys),'rain-rate files; newest',keys[-1:] )
if keys:
    r=S.head(G+keys[-1]); s=re.search(r'_s(\d{4})(\d{3})(\d\d)(\d\d)',keys[-1]).groups(); st=dt.datetime(int(s[0]),1,1)+dt.timedelta(days=int(s[1])-1,hours=int(s[2]),minutes=int(s[3])); print('scan',st,'posted',r.headers['Last-Modified'],'size',r.headers['Content-Length'])
LA=np.arange(18,31.51,.04); LO=np.arange(-98.5,-78.99,.04); la,lo=np.meshgrid(LA,LO,indexing='ij')
def scan(la,lo,x):  # lat/lon -> GOES fixed grid angles
    a,b,H,l0=6378137.,6356752.31414,35786023.+6378137.,np.radians(x); e2=1-b*b/a/a; p,l=np.radians(la),np.radians(lo); pc=np.arctan(b*b/a/a*np.tan(p)); rc=b/np.sqrt(1-e2*np.cos(pc)**2)
    X=H-rc*np.cos(pc)*np.cos(l-l0);Y=-rc*np.cos(pc)*np.sin(l-l0);Z=rc*np.sin(pc);return np.arctan(Z/X),np.arcsin(-Y/np.sqrt(X*X+Y*Y+Z*Z))
def goes(key,var):
    f=h5py.File(io.BytesIO(S.get(G+key,timeout=60).content)); l0=float(np.ravel(f['goes_imager_projection'].attrs['longitude_of_projection_origin'])[0]); y,x=scan(la,lo,l0)
    ax=lambda n:f[n][:]*float(np.ravel(f[n].attrs['scale_factor'])[0])+float(np.ravel(f[n].attrs['add_offset'])[0]); xs,ys=ax('x'),ax('y'); i=np.rint((x-xs[0])/(xs[1]-xs[0])).astype(int); j=np.rint((y-ys[0])/(ys[1]-ys[0])).astype(int)
    d=f[var]; j0,j1,i0,i1=j.min(),j.max()+1,i.min(),i.max()+1; v=d[j0:j1,i0:i1].astype(float); fv=float(np.ravel(d.attrs['_FillValue'])[0]); 
    if d.attrs.get('_Unsigned') is not None: v=np.where(v<0,v+65536,v); fv=fv+65536 if fv<0 else fv
    v[v==fv]=np.nan; v=v*float(np.ravel(d.attrs['scale_factor'])[0])+float(np.ravel(d.attrs['add_offset'])[0]); return v[j-j0,i-i0]
T=lambda k:(lambda s:dt.datetime(int(s[0]),1,1)+dt.timedelta(days=int(s[1])-1,hours=int(s[2]),minutes=int(s[3])))(re.search(r'_s(\d{4})(\d{3})(\d\d)(\d\d)',k).groups())
pick=keys[-19:]+keys[:-19][::3]; pick.sort(); out={}
c13=[]; 
for h in hrs: c13+=[k for k in ls(G,f'ABI-L2-CMIPF/{h:%Y/%j/%H}/OR_ABI-L2-CMIPF-M6C13')[0]]
mr=[]; 
for d in sorted({h.date() for h in hrs}): 
    pre=f'CONUS/MergedReflectivityQCComposite_00.50/{d:%Y%m%d}/'; after=''
    while True:
        k=ls(M,pre,'',after)[0]; mr+=k
        if len(k)<1000: break
        after=k[-1]
print('IR files',len(c13),'radar mosaics',len(mr),mr[-1:]); MT=lambda k:dt.datetime.strptime(re.search(r'(\d{8}-\d{6})',k).group(1),'%Y%m%d-%H%M%S')
def one(k):
    t=T(k); mid=t+dt.timedelta(minutes=4); r=goes(k,'RRQPE'); c=min(c13,key=lambda q:abs(T(q)-t)); ir=goes(c,'CMI'); m=min(mr,key=lambda q:abs(MT(q)-mid)); h=ec.codes_new_from_message(gzip.decompress(S.get(M+m,timeout=60).content)); v=ec.codes_get_values(h); nx,ny=ec.codes_get(h,'Ni'),ec.codes_get(h,'Nj'); la0=ec.codes_get(h,'latitudeOfFirstGridPointInDegrees'); lo0=(ec.codes_get(h,'longitudeOfFirstGridPointInDegrees')+180)%360-180; v=v.reshape(ny,nx)
    # strongest radar value in each 0.04 degree box (4 x 4 cells of 0.01)
    j=np.rint((la0-LA)/.01).astype(int); i=np.rint((LO-lo0)/.01).astype(int); mx=np.full((len(LA),len(LO)),-999.)
    for dj in range(-2,2):
        for di in range(-2,2): mx=np.maximum(mx,v[np.clip(j+dj,0,ny-1)][:,np.clip(i+di,0,nx-1)])
    return t,r,ir,mx,m
with cf.ThreadPoolExecutor(4) as ex: R=list(ex.map(one,pick))
ti=[r[0].isoformat() for r in R]; q=lambda a,s,o:np.clip(np.nan_to_num((a-o)*s,nan=0),0,255).astype(np.uint8)
np.savez_compressed('gulf.npz',t=np.array(ti),la=LA,lo=LO,rr=np.stack([np.clip(np.nan_to_num(r[1])*2,0,254).astype(np.uint8) for r in R]),ir=np.stack([q(r[2],1.5,170) for r in R]),mrms=np.stack([np.where(r[3]<=-900,0,np.where(r[3]<0,1,np.clip(r[3]*2+1,1,255))).astype(np.uint8) for r in R]))
a=R[-1]; print(ti[0],ti[-1],len(ti),'max rain',np.nanmax(a[1]),'min IR',np.nanmin(a[2]),'mrms no-coverage share',(a[3]<=-900).mean().round(3)); j=int(round((27.195-18)/.04));i=int(round((-90.027+98.5)/.04)); print('at Atlantis: rain',a[1][j,i],'IR',a[2][j,i],'mosaic',a[3][j,i])
