from load import *
import pickle,json
O=pickle.load(open('out.pkl','rb')); logit=lambda p:np.log(p/(1-p)); S2={'today':D.score.values}
for k,P in O.items(): S2[k]=.5*logit(P[:,0])+.5*logit(P[:,1])
r=json.load(open('learn.json'))['rank']; print({k:r[k] for k in r if k!='feats'}); print([(f['k'],f['w']) for f in r['feats']])
x={'cat':D['cat'],'tp':D.tp,'env':D.env,'lsh':D.lsh,'dsh':D.dsh,'cape':np.minimum(D.cape,4000),'watch':0*D.tp}; d=0
for f in r['feats']:
    q=f['w']*(x[f['k']]-f['mean'])/f['sd']/max(r['b'],.15)*r['trust']; d=d+np.where(abs(q)>=.05,np.round(q,2),0)
S2['live app (learned from 9 days)']=(D.score+np.clip(d,-r['cap'],r['cap'])).values
rep(D,S2['live app (learned from 9 days)'],'live app (learned from 9 days)')
top={}
for k,s in S2.items():
    P=picks(D,s); i=np.array([p[0] for p in P]);rk=np.array([p[1] for p in P]);top[k]=(D.iloc[i[rk==0]].reset_index(drop=True),pd.DataFrame({'di':D.di.values[i],'s':D.sev.values[i],'t':D.tor50.values[i],'n':D.n_sev.values[i]}).groupby('di').mean())
rng=np.random.default_rng(1);B=rng.integers(0,1538,(4000,1538)); a=top['today']
for k in S2:
    if k=='today':continue
    b=top[k]; o=[]
    for nm,u,v in (('#1 severe25',b[0].sev,a[0].sev),('#1 tornado50',b[0].tor50,a[0].tor50),('#1 tornado25',b[0].tor,a[0].tor),('top5 severe25',b[1].s,a[1].s),('top5 tornado50',b[1].t,a[1].t)):
        z=(u.values-v.values)*100;q=z[B].mean(1);o.append(f"{nm} {z.mean():+.1f} [{np.percentile(q,2.5):+.1f},{np.percentile(q,97.5):+.1f}]")
    print(f"{k:32s}",' | '.join(o))
k='+ simulated storms too'; T=pd.DataFrame({'y':a[0].year,'sev now':a[0].sev,'sev new':top[k][0].sev,'tor50 now':a[0].tor50,'tor50 new':top[k][0].tor50}); print((T.groupby('y').mean()*100).round(1)); T['mon']=a[0].mon; T['cool']=T.mon.isin([11,12,1,2,3]); print((T.groupby('cool').mean()*100).round(1), T.cool.sum())
# tornado odds calibration: the model's chance vs what happened, held-out years
P=O[k][:,0]; q=pd.cut(P,[0,.01,.02,.05,.1,.2,.3,1]); print(pd.DataFrame({'q':q,'p':P,'y':D.tor}).groupby('q').agg(n=('y','size'),said=('p','mean'),got=('y','mean')).round(3))
