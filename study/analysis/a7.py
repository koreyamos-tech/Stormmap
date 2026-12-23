src=open('a4.py').read(); exec(src[:src.index("V={'A no")])
import json,glob
U=pd.concat([pd.read_csv(f,header=None,names=['day','lat','lon','u17']) for f in glob.glob(S+'uh-*.csv.gz')]).drop_duplicates(['day','lat','lon']); D=D.merge(U,on=['day','lat','lon'],how='left'); print('missing',D.u17.isna().sum(),D.day[D.u17.isna()].nunique()); 
ok=D.u17.notna().values; D=D[ok].reset_index(drop=True); D['di']=pd.factorize(D.day)[0]; X=X[ok].reset_index(drop=True); w=w[ok]; X['u17']=np.log1p(D.u17); mu=X.mean();sd=X.std();Z=(X-mu)/sd
print('within-day tor/sev: study field %.3f %.3f | app file, every hour %.3f %.3f'%(dayauc(D.di,D.mx_uh03,D.tor)[0],dayauc(D.di,D.mx_uh03,D.sev)[0],dayauc(D.di,D.u17,D.tor)[0],dayauc(D.di,D.u17,D.sev)[0]))
rep(D,D.score,'today'); res={}
for k,c in {'alternate hours':['cat','ltp','env','uh03'],'every hour, app file':['cat','ltp','env','u17']}.items():
    P=cv(c); res[k]=.7*logit(P[:,0])+.3*logit(P[:,1]); rep(D,res[k],k)
n=D.di.nunique(); rng=np.random.default_rng(1);B=rng.integers(0,n,(4000,n)); first=lambda s:D.iloc[[p[0] for p in picks(D,s,1)]]; a=first(D.score); b=first(res['every hour, app file']); 
for f in('sev','tor50','tor'):
    z=(b[f].values-a[f].values)*100.;q=z[B].mean(1); print(f,f'{a[f].mean()*100:.1f} -> {b[f].mean()*100:.1f}  {z.mean():+.1f} [{np.percentile(q,2.5):+.1f},{np.percentile(q,97.5):+.1f}]')
print((pd.DataFrame({'y':a.year.values,'sev0':a.sev.values,'sev1':b.sev.values,'t0':a.tor.values,'t1':b.tor.values,'t50_0':a.tor50.values,'t50_1':b.tor50.values}).groupby('y').mean()*100).round(1))
c=['cat','ltp','env','u17']; al=np.ones(len(D),bool); r={}
for t in('tor','sev'):
    m=fit(c,t,al); bb=m.coef_[0]/sd[c].values; r[t]=[round(float(m.intercept_[0]-(bb*mu[c].values).sum()),4)]+[round(float(x),4) for x in bb]
XX=X[c].values; lt=r['tor'][0]+XX@np.array(r['tor'][1:]); s=.7*lt+.3*(r['sev'][0]+XX@np.array(r['sev'][1:])); qq=np.array([0,.1,.25,.4,.55,.7,.8,.9,.95,.98,.995,.999,1])
print(json.dumps(r)); print([[round(float(x),2),round(float(y),2)] for x,y in zip(np.quantile(s,qq),np.quantile(D.score,qq))]); print('u17 quantiles of #1',np.quantile(b.u17,[.1,.25,.5,.75,.9]).round(0),'all',np.quantile(D.u17,[.5,.75,.9,.97]).round(0))
g=pd.DataFrame({'p':100/(1+np.exp(-lt)),'y':D.tor}); print(g.groupby(pd.cut(g.p,[0,1,2,5,10,20,30,100])).agg(n=('y','size'),said=('p','mean'),got=('y',lambda x:x.mean()*100)).round(1))
for i in (24,9000,60000): print(D.loc[i,['dn','tp','env','u17']].to_dict(), 's',round(float(s[i]),4),'torP',round(float(1/(1+np.exp(-lt[i]))),5))
