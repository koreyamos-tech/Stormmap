import re
src=open('a4.py').read(); exec(src[:src.index("V={'A no")])
V={'S cat ltp env lsh uh03':['cat','ltp','env','lsh','uh03'],'T cat ltp env uh03':['cat','ltp','env','uh03'],'T2 cat ltp env uh':['cat','ltp','env','uh'],'T3 cat ltp uh03':['cat','ltp','uh03'],'N cat ltp env lsh (no storms)':['cat','ltp','env','lsh'],'N2 cat ltp env':['cat','ltp','env']}
out={'today':D.score.values}
for k,c in V.items():
    P=cv(c)
    for wt in (.5,.7):
        s=wt*logit(P[:,0])+(1-wt)*logit(P[:,1]); rep(D,s,f'{k} w{wt}'); out[k+str(wt)]=s
    m=[fit(c,t,np.ones(len(D),bool)) for t in('tor','sev')]; print('     ',[(x,round(float(a),2),round(float(b),2)) for x,a,b in zip(c,m[0].coef_[0],m[1].coef_[0])])
    i=[p[0] for p in picks(D,out[k+'0.5'])]; g=pd.DataFrame({'p':P[i,0]*100,'y':D.tor.values[i]}); print('      odds on picks said %.2f got %.2f |'%(g.p.mean(),g.y.mean()*100),(g.groupby(pd.cut(g.p,[0,1,2,5,10,20,100])).agg(said=('p','mean'),got=('y',lambda x:x.mean()*100))).round(1).values.tolist())
rng=np.random.default_rng(1);B=rng.integers(0,1538,(4000,1538))
def first(s): P=picks(D,s,1); return D.iloc[[p[0] for p in P]]
a=first(out['today'])
for k in out:
    b=first(out[k]); r=[]
    for f in('sev','tor50','tor'):
        z=(b[f].values-a[f].values)*100.;q=z[B].mean(1); r.append(f'{f} {z.mean():+.1f} [{np.percentile(q,2.5):+.1f},{np.percentile(q,97.5):+.1f}]')
    print(k,r)
