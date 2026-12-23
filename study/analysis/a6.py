src=open('a4.py').read(); exec(src[:src.index("V={'A no")])
import json
c=['cat','ltp','env','uh03']; al=np.ones(len(D),bool); r={}
for t in('tor','sev'):
    m=fit(c,t,al); b=m.coef_[0]/sd[c].values; r[t]=[round(float(m.intercept_[0]-(b*mu[c].values).sum()),4)]+[round(float(x),4) for x in b]
print(json.dumps(r)); XX=X[c].values
lt=r['tor'][0]+XX@np.array(r['tor'][1:]); ls=r['sev'][0]+XX@np.array(r['sev'][1:]); s=.7*lt+.3*ls
q=np.array([0,.1,.25,.4,.55,.7,.8,.9,.95,.98,.995,.999,1]); a=np.quantile(s,q); b=np.quantile(D.score,q)
print('knots',[[round(float(x),2),round(float(y),2)] for x,y in zip(a,b)])
print('hist old score',np.quantile(D.score,[.01,.5,.9,.99,1]).round(2)); m=np.interp(s,a,b); rep(D,m+s*1e-6,'mapped'); rep(D,D.score,'today')
print('corr with old',np.corrcoef(m,D.score)[0,1].round(3)); d=m-D.score; print('change',np.quantile(d,[.01,.1,.5,.9,.99]).round(2))
g=D.groupby(pd.cut(D.mx_uh03,[-1,1,3,5,10,20,33,50,75,100,150,1000])).agg(n=('tor','size'),tor=('tor','mean'),sev=('sev','mean'));g[['tor','sev']]*=100;print(g.round(1))
i=[p[0] for p in picks(D,m,1)];j=[p[0] for p in picks(D,D.score,1)];print('same #1 pick',np.mean([x==y for x,y in zip(i,j)]).round(3))
print('uh03 of #1 pick',np.quantile(D.mx_uh03.values[i],[.1,.25,.5,.75,.9]).round(0), 'hidden odds max',(1/(1+np.exp(-lt))).max().round(3))
# uh snapping test: value taken 0.1 deg away would matter little: use neighbour spot noise 15%
rng=np.random.default_rng(3); n=np.exp(rng.normal(0,.25,len(D))); l2=r['tor'][0]+np.c_[XX[:,:3],np.log1p(D.mx_uh03*n)]@np.array(r['tor'][1:]); s2=.7*l2+.3*(r['sev'][0]+np.c_[XX[:,:3],np.log1p(D.mx_uh03*n)]@np.array(r['sev'][1:])); rep(D,s2,'with 25% noise in rotation')
for k in (12,24,100,400,2000,9000): print(k, D.loc[k,['cat','tp','env','mx_uh03','score']].round(3).to_dict(), round(float(m[k]),2), round(float(1/(1+np.exp(-lt[k]))),4))
