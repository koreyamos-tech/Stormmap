import pandas as pd, numpy as np, glob, warnings; warnings.filterwarnings('ignore')
S='parts/'  # the collected part-*.csv.gz files (branch study-files)
D=pd.concat([pd.read_csv(f) for f in glob.glob(S+'part-*.csv.gz')]).sort_values(['day','lat','lon']).reset_index(drop=True)
CAT={2:.5,3:2,4:4,5:6,6:8,8:10}
D['cat']=D.dn.map(CAT).fillna(0); tb=np.select([D.tp>=15,D.tp>=10,D.tp>=5,D.tp>=2],[3,2,1,.5],0)
D['spc']=np.minimum(10,D['cat']+tb+D.sig); D['env']=10*(1-np.exp(-D.comp)); D['score']=.5*D.spc+.5*D.env
D['tor']=(D.n_tor>0).astype(int); D['sev']=(D.n_sev>0).astype(int); D['tor50']=(D.d_tor<=80.5).astype(int); D['year']=D.day.str[:4].astype(int); D['mon']=D.day.str[5:7].astype(int)
D['di']=pd.factorize(D.day)[0]
def dayauc(d,s,y,minpos=1):
    out=[]
    for k,g in pd.DataFrame({'d':d,'s':s,'y':y}).groupby('d'):
        p=g.s[g.y==1].values;n=g.s[g.y==0].values
        if len(p)<minpos or len(n)<1: continue
        r=pd.Series(np.r_[p,n]).rank().values; out.append((r[:len(p)].sum()-len(p)*(len(p)+1)/2)/len(p)/len(n))
    return np.mean(out),len(out)
def picks(D,s,k=5,km=100):  # the app's rule: best spots at least 100 km apart
    s=np.asarray(s); keep=[]
    la=D.lat.values;lo=D.lon.values
    for _,ix in D.groupby('di').indices.items():
        o=ix[np.argsort(-s[ix],kind='stable')]; ch=[]
        for i in o:
            if all(np.hypot((la[i]-la[j])*111.2,(lo[i]-lo[j])*111.2*np.cos(np.radians(la[i])))>km for j in ch): ch.append(i)
            if len(ch)==k: break
        keep.append([(i,r) for r,i in enumerate(ch)])
    return [x for y in keep for x in y]
def rep(D,s,name):
    P=picks(D,s); i=np.array([p[0] for p in P]); r=np.array([p[1] for p in P]); T=D.iloc[i]
    g4=D.groupby('di').dn.transform('max').values[i]>=4
    a=dayauc(D.di,s,D.tor)[0]; b=dayauc(D.di,s,D.sev)[0]
    f=lambda m:f"tor25 {T.tor[m].mean()*100:5.1f} tor50 {T.tor50[m].mean()*100:5.1f} sev25 {T.sev[m].mean()*100:5.1f}"
    print(f"{name:34s} AUC tor {a:.3f} sev {b:.3f} | #1 pick {f(r==0)} | top5 {f(r>=0)} | #1 on Slight+ days {f((r==0)&g4)}")
