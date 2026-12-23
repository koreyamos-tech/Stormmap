"""Fit the offshore storm picture (scripts/sea_core.py) on 510 scenes near the Gulf coast, where radar sees well, and test it on dates it never saw."""
import sys,glob,json,numpy as np,time; sys.path.insert(0,'scripts')
from sea_core import *; from scipy import ndimage as N; from joblib import Parallel,delayed
from sklearn.ensemble import HistGradientBoostingClassifier as C
sites=np.array([[a,b] for i,a,b in json.load(open('data/nexrad.json'))['sites'] if 22<a<34 and -101<b<-77]); dist=np.min([np.hypot((la-a)*111.2,(lo-b)*111.2*np.cos(np.radians(la))) for a,b in sites],0)
w=np.load('s/study/sea/water.npy'); good=(dist<180)&(la<30.8); TH=(20,35,45); near=lambda b,r:N.binary_dilation(b,iterations=r)
SC=[]
for f in sorted(glob.glob('g/gulf-[0-9].npz')+glob.glob('g/gulf-q*.npz')):
    d=dict(np.load(f))
    for i,t in enumerate(d['t']):
        if (d['c13'][i]==0).mean()>.02: continue
        r=d['ref'][i].astype(np.float32); SC.append((str(t),(d['c13'][i]/1.6+170,d['p13'][i]/1.6+170,d['c09'][i]/2.2+180,d['c08'][i]/2.5+180,d['fl'][i]),np.where(r<=1,0,(r-1)/2),good&(d['ref'][i]>0),'q' not in f))
fold=np.array([sum(map(int,s[0][:10].replace('-','')))*7919%5 if 0 else (np.datetime64(s[0][:10]).astype(int)//3)%5 for s in SC]); print(len(SC),'scenes; per test group',np.bincount(fold),flush=True)  # three days at a time, so one storm system isn't on both sides
def sample(i):
    rng=np.random.default_rng(i); s=SC[i]; m=s[3]&maybe(s[1][0],s[1][4]); ix=np.flatnonzero(m); y=s[2].ravel()[ix]; p=np.where(y>=45,.5,np.where(y>=30,.2,np.where(y>5,.06,.02))); k=rng.random(len(ix))<p; ix=ix[k]; X=feats(*s[1]); return X.reshape(-1,X.shape[-1])[ix],y[k],1/p[k]
Z=Parallel(4)(delayed(sample)(i) for i in range(len(SC))); print('samples',sum(len(z[1]) for z in Z),flush=True)
def fit(tr):
    X=np.vstack([Z[i][0] for i in tr]);y=np.concatenate([Z[i][1] for i in tr]);k=np.concatenate([Z[i][2] for i in tr]); return [C(max_iter=130,learning_rate=.1,max_leaf_nodes=24,min_samples_leaf=300,l2_regularization=10,early_stopping=False).fit(X,y>=t,sample_weight=k) for t in TH]
def export(ms):
    o={}
    for k,c in enumerate(ms):
        T=[p[0].nodes for p in c._predictors]; n=max(map(len,T)); g=lambda fn,dt:np.stack([np.pad(fn(t).astype(dt),(0,n-len(t))) for t in T])
        o[f'f{k}']=g(lambda t:np.where(t['is_leaf'],-1,t['feature_idx'].astype(int)),np.int16);o[f't{k}']=g(lambda t:np.where(t['is_leaf'],0,t['num_threshold']),np.float32);o[f'l{k}']=g(lambda t:t['left'],np.int16);o[f'r{k}']=g(lambda t:t['right'],np.int16);o[f'v{k}']=g(lambda t:t['value'],np.float32);o[f'b{k}']=np.float32(np.ravel(c._baseline_prediction)[0])
    return o
def prob(m,s):
    go=maybe(s[1][0],s[1][4]);X=feats(*s[1])[go];o=[]
    for k in range(3): z=np.zeros(la.shape,np.float32); z[go]=predict(m,k,X) if len(X) else 0; o.append(z)
    return o
t0=time.time();P={}
for q in range(5):
    ms=fit(np.flatnonzero(fold!=q)); m=export(ms)
    if q==0: X=Z[0][0][:2000]; print('same as sklearn:',max(abs(predict(m,k,X)-ms[k].predict_proba(X)[:,1]).max() for k in range(3)))
    te=np.flatnonzero(fold==q)
    for i,p in zip(te,Parallel(4)(delayed(prob)(m,SC[i]) for i in te)): P[i]=p
    print('group',q,round(time.time()-t0),'s',flush=True)
sea=good&w; cut=[]; LEAN=(1.0,1.25,1.25)  # on a platform a missed storm is worse than a false alarm
for k,t in enumerate(TH):  # the cut where the picture covers as much sea as radar does, over all scenes, on dates it wasn't fitted on
    o=sum(int(((s[2]>=t)&s[3]&sea).sum()) for s in SC); a=np.concatenate([P[i][k][s[3]&sea&(P[i][k]>.02)] for i,s in enumerate(SC)]); cut.append(float(np.sort(a)[-int(o*LEAN[k])]))
print('cuts',[round(c,3) for c in cut])
V={i:tidy(level(P[i],cut),SC[i][1][4]) for i in range(len(SC))}; LV=(5,10,13)
def table(name,ix,reg,ref=1):
    o=[]
    for k,t in enumerate(TH):
        a=np.zeros(5)
        for i in ix: s=SC[i]; mk=s[3]&reg if ref else reg&(s[2]>0); ob=(s[2]>=t)&mk; fc=V[i]>=LV[k]; a+=[ob.sum(),(ob&near(fc,4)).sum(),(fc&mk).sum(),(fc&mk&near(s[2]>=t,4)).sum(),(ob&near(fc,2)).sum()]
        o.append(f'{("rain","strong","intense")[k]} found {a[1]/max(a[0],1)*100:.0f}% (5 mi {a[4]/max(a[0],1)*100:.0f}%) right {a[3]/max(a[2],1)*100:.0f}% area x{a[2]/max(a[0],1):.2f}')
    print(f'{name:26s} n={len(ix):3d} | '+' | '.join(o),flush=True)
al=np.arange(len(SC)); st=np.array([s[4] for s in SC]); hr=np.array([int(s[0][11:13]) for s in SC]); mo=np.array([int(s[0][5:7]) for s in SC])
print('\nwithin 10 miles, on dates it never saw'); table('water, all',al,sea); table('water, stormy scenes',al[st],sea); table('water, ordinary days',al[~st],sea); table('land + water',al,good)
night=(hr<11); table('water, night',al[night],sea); table('water, day',al[(hr>=14)&(hr<23)],sea); table('water, May-Oct',al[(mo>=5)&(mo<=10)],sea); table('water, Nov-Apr',al[(mo<5)|(mo>10)],sea)
ring=(dist>=230)&(dist<330)&w; print('\nfar from radar (143-205 miles out), where radar sees only tall storms: of what radar did see'); 
for k,t in enumerate(TH): a=np.zeros(2); [a.__iadd__([((SC[i][2]>=t)&ring).sum(),((SC[i][2]>=t)&ring&near(V[i]>=LV[k],4)).sum()]) for i in al]; print(f'  {t} dBZ: the picture had it within 10 mi {a[1]/max(a[0],1)*100:.0f}% of the time ({int(a[0])} boxes)')
fa=[int(((V[i]>=10)&SC[i][3]&sea).sum()) for i in al if not ((SC[i][2]>=35)&SC[i][3]&sea).any()]; print(f'\nscenes with no strong echo on the water anywhere: {len(fa)}; the picture showed a strong storm in {sum(x>0 for x in fa)}, 5+ boxes in {sum(x>=5 for x in fa)}')
bl=np.zeros((2,4))
for i in al:
    s=SC[i];mk=s[3]&sea;ob=(s[2]>=35)&mk
    for j,fc in enumerate((near(s[1][4]>0,2)&mk,(s[1][0]<215)&mk)): bl[j]+=[ob.sum(),(ob&near(fc,4)).sum(),fc.sum(),(fc&near(s[2]>=35,4)).sum()]
for n,a in zip(('lightning alone','cold cloud alone'),bl): print(f'{n}: strong found {a[1]/a[0]*100:.0f}% right {a[3]/a[2]*100:.0f}% area x{a[2]/a[0]:.2f}')
print('\nwhole storms on the water (35+ dBZ touching boxes, by size in square miles): shown as strong within 10 miles / as at least rain within 10 miles')
for lo_,hi_ in((3,8),(8,30),(30,100),(100,1e9)):
    z=np.zeros(3)
    for i in al:
        s=SC[i];n,c=N.label((s[2]>=35)&s[3]&sea,np.ones((3,3)))
        if not c: continue
        ix=np.arange(1,c+1);sz=N.sum_labels(np.ones_like(n),n,ix);ok=(sz>=lo_)&(sz<hi_);z+=[ok.sum(),(N.maximum(near(V[i]>=10,4),n,ix)[ok]>0).sum(),(N.maximum(near(V[i]>=5,4),n,ix)[ok]>0).sum()]
    print(f'  {lo_*7.3:.0f}-{min(hi_*7.3,99999):.0f} sq mi: {int(z[0])} storms, strong {z[1]/z[0]*100:.0f}%, at least rain {z[2]/z[0]*100:.0f}%')
z=np.zeros(3)
for i in al:
    s=SC[i];n,c=N.label((V[i]>=10)&s[3]&sea,np.ones((3,3)))
    if c: ix=np.arange(1,c+1); z+=[c,(N.maximum(near(s[2]>=35,4),n,ix)>0).sum(),(N.maximum(near(s[2]>=20,4),n,ix)>0).sum()]
print(f'storms it showed as strong: {int(z[0])}; radar had a strong echo within 10 mi {z[1]/z[0]*100:.0f}%, at least rain {z[2]/z[0]*100:.0f}%')
print('what a tap says (strongest within 5 mi) against radar within 5 mi:')
for nm,a_,b_ in(('no rain showing',0,5),('rain likely',5,10),('strong likely',10,13),('intense likely',13,16)):
    z=np.zeros(4)
    for i in al: s=SC[i];mk=s[3]&sea;q=N.maximum_filter(V[i],5);x=mk&(q>=a_)&(q<b_);r=N.maximum_filter(s[2],5);z+=[x.sum(),(x&(r>=20)).sum(),(x&(r>=35)).sum(),(x&(r>=45)).sum()]
    print(f'  {nm}: rain {z[1]/z[0]*100:.1f}%, strong {z[2]/z[0]*100:.1f}%, intense {z[3]/z[0]*100:.1f}%')
# what a tap says: how often real radar had it within 5 / 10 miles, by picture level
print('under a strong storm on radar, the page would say (strongest within 5 mi):')
for nm,sel in(('all',al),('ordinary days',al[~st])):
  for k,t in((1,35),(2,45)):
    z=np.zeros(4)
    for i in sel: s=SC[i];x=(s[2]>=t)&s[3]&sea;q=N.maximum_filter(V[i],5);z+=[x.sum(),(x&(q<5)).sum(),(x&(q>=5)&(q<10)).sum(),(x&(q>=10)).sum()]
    print(f'  {nm} {t} dBZ: nothing {z[1]/z[0]*100:.0f}%, rain {z[2]/z[0]*100:.0f}%, strong {z[3]/z[0]*100:.0f}%')
m=export(fit(al)); m['cut']=np.array(cut,np.float32); np.savez_compressed('sea-model.npz',**m); import os; print('model',os.path.getsize('sea-model.npz'),'bytes')
