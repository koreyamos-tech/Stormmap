"""Fit and test what comes next at a spot offshore (scripts/sea_core.py next_feats): when lightning comes within 10 miles, when it's gone, and when
radar sees a strong storm within 5 miles. 90 four-hour sequences (seq.py, seqfl.py). Usage: next.py CORE_DIR SEQ_DIR feats|fit"""
import sys,glob,pickle,json,numpy as np; sys.path.insert(0,sys.argv[1]); import sea_core as sc
from scipy import ndimage as N; from joblib import Parallel,delayed; DIR=sys.argv[2]; HERE=__file__.rsplit('/',1)[0]
sites=np.array([[a,b] for i,a,b in json.load(open(sys.argv[1]+'/../data/nexrad.json'))['sites'] if 22<a<34 and -101<b<-77]); dist=np.min([np.hypot((sc.la-a)*111.2,(sc.lo-b)*111.2*np.cos(np.radians(sc.la))) for a,b in sites],0); water=np.load(HERE+'/water.npy')
g=np.zeros_like(water); g[2::5,2::5]=1; J,I=np.nonzero(water&g&(sc.la<30.7)&(sc.la>18.3)&(sc.lo<-79.4)&(sc.lo>-98.1)); D10,D5=sc.disk(sc.R10),sc.disk(8.)
def grid(F,a,b): k=(F[:,2]>=a)&(F[:,2]<b); g=np.zeros((sc.NY,sc.NX),np.int32); j,i=np.rint((F[k,0]-18)/.04).astype(int),np.rint((F[k,1]+98.5)/.04).astype(int); ok=(j>=0)&(j<sc.NY)&(i>=0)&(i<sc.NX); np.add.at(g,(j[ok],i[ok]),1); return g
def go(f,n):
    d=np.load(f); t=str(d['t'][n]); z=d['z'][n]; ref=d['ref'][n]; F=np.load(f.replace('seq-','fl-'))[f'f{n}']; X=[];Y=[]; rad=dist[J,I]<150
    H=np.stack([N.maximum_filter(grid(F,m,m+1)>0,footprint=D10)[J,I] for m in range(-15,244)])  # each minute: any flash within 10 miles?
    R=np.stack([N.maximum_filter(r,footprint=D5)[J,I]>=36 for r in ref])
    for k in range(5,15,2):
        t0=10*k+5; i0=t0+15; M=sc.track([(10*q,z[q]) for q in range(k+1)]); x=sc.next_feats(z[k],z[k-2],grid(F,t0-10,t0),grid(F,t0-20,t0-10),M,J,I); now=H[i0-10:i0].any(0); h=min(90,len(H)-i0)
        hit=H[i0:i0+h]; tl=np.where(hit.any(0),hit.argmax(0)+1,999)
        q=~np.concatenate([H[i0:],np.zeros((0,len(J)),bool)]); run=np.zeros(len(J)); te=np.full(len(J),999.)  # gone: the start of the first 20 minutes without a flash within 10 miles
        for m in range(q.shape[0]): run=np.where(q[m],run+1,0); te[(te==999)&(run>=20)]=m-19
        r0=2*k+1; nS=R[r0-1:r0+2].any(0); rh=R[r0:r0+19]; ts=np.where(rh.any(0),rh.argmax(0)*5.,999.); ts[~rad]=np.nan; keep=(x[:,0]<200)|(x[:,2]<130)|now
        X.append(x[keep]); Y.append(np.c_[now,tl,te,nS,ts][keep])
    return t,np.concatenate(X),np.concatenate(Y).astype(np.float32)
TARGETS=[(f'L{h}',lambda Y:Y[:,0]==0,lambda Y,h=h:Y[:,1]<=h) for h in(10,20,30,45,60,90)]+[(f'E{h}',lambda Y:Y[:,0]==1,lambda Y,h=h:Y[:,2]<=h) for h in(10,20,30,45,60,80)]+[('S0',lambda Y:~np.isnan(Y[:,4]),lambda Y:Y[:,3]==1)]+[(f'S{h}',lambda Y:~np.isnan(Y[:,4])&(Y[:,3]==0),lambda Y,h=h:Y[:,4]<=h) for h in(20,40,60,90)]
if sys.argv[3]=='feats':
    o=Parallel(3,batch_size=1)(delayed(go)(f,n) for f in sorted(glob.glob(DIR+'/seq-*.npz')) for n in range(9)); pickle.dump(o,open(DIR+'/next.pkl','wb')); print(sum(len(x[1]) for x in o))
else:
    from sklearn.ensemble import HistGradientBoostingClassifier as C; from sklearn.metrics import roc_auc_score
    o=pickle.load(open(DIR+'/next.pkl','rb')); X=np.concatenate([x[1] for x in o]);Y=np.concatenate([x[2] for x in o]);g=np.concatenate([np.full(len(x[1]),(np.datetime64(x[0][:10]).astype(int)//3)%5) for x in o]); out={};P={}
    mk=lambda:C(max_iter=80,learning_rate=.1,max_leaf_nodes=9,min_samples_leaf=600,l2_regularization=10,early_stopping=False)
    for n,ms,yf in TARGETS:
        ix=np.flatnonzero(ms(Y)); y=yf(Y)[ix]; p=np.zeros(len(ix)); c0=None
        for f in range(5): tr=g[ix]!=f; c=mk().fit(X[ix[tr]],y[tr]); p[~tr]=c.predict_proba(X[ix[~tr]])[:,1]
        P[n]=(ix,p); print(f'{n}: base {y.mean():.3f} auc {roc_auc_score(y,p):.3f} | '+' '.join(f'[{a:.2f}] {k.mean()*100:.1f}%:{y[k].mean()*100:.0f}% ({y[k].sum()/y.sum()*100:.0f}%)' for a,b in((0,.05),(.05,.1),(.1,.2),(.2,.3),(.3,.5),(.5,.7),(.7,.85),(.85,1.01)) for k in[(p>=a)&(p<b)] if k.any()),flush=True)
        c=mk().fit(X[ix],y); T=[q[0].nodes for q in c._predictors]; w=max(map(len,T)); G=lambda fn,dt:np.stack([np.pad(fn(t).astype(dt),(0,w-len(t))) for t in T])
        out|={f'f{n}':G(lambda t:np.where(t['is_leaf'],-1,t['feature_idx'].astype(int)),np.int16),f't{n}':G(lambda t:np.where(t['is_leaf'],0,t['num_threshold']),np.float32),f'l{n}':G(lambda t:t['left'],np.int16),f'r{n}':G(lambda t:t['right'],np.int16),f'v{n}':G(lambda t:t['value'],np.float32),f'b{n}':np.float32(np.ravel(c._baseline_prediction)[0])}
        q=ix[:3000]; print('   export matches',abs(sc.predict(out,n,X[q])-c.predict_proba(X[q])[:,1]).max())
    np.savez_compressed(DIR+'/sea-next.npz',**out); pickle.dump((P,g),open(DIR+'/nextP.pkl','wb'))
