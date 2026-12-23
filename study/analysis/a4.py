from load import *
from sklearn.linear_model import LogisticRegression
L=lambda x:np.log1p(np.maximum(x,0)); logit=lambda p:np.log(p/(1-p))
X=pd.DataFrame({'cat':D['cat'],'ltp':L(D.tp),'sig':D.sig,'env':D.env,'comp':np.sqrt(D.comp),'cape':np.sqrt(np.minimum(D.cape,4000)),'cin':np.minimum(D.cin,300),'td':np.clip(D.tdF,30,75),'dsh':np.minimum(D.dsh,80),'lsh':np.minimum(D.lsh,60),'uh':L(D.mx_uh),'uh03':L(D.mx_uh03),'ref':np.clip(D.mx_ref,0,70)})
X['tpuh']=X.ltp*X.uh03
w=np.minimum(80/D.groupby('di').di.transform('size'),2).values; mu=X.mean();sd=X.std();Z=(X-mu)/sd
def fit(c,t,tr): return LogisticRegression(C=.05,max_iter=500).fit(Z.loc[tr,c],D[t][tr],sample_weight=w[tr])
def cv(c):
    P=np.zeros((len(D),2))
    for y in sorted(D.year.unique()):
        tr=(D.year!=y).values
        for j,t in enumerate(('tor','sev')): P[~tr,j]=fit(c,t,tr).predict_proba(Z.loc[~tr,c])[:,1]
    return P
V={'A no storms':['cat','ltp','sig','env','cape','cin','td','dsh','lsh'],'A2 no storms small':['cat','ltp','sig','env','td','lsh'],
'B full + storms':['cat','ltp','sig','env','cape','cin','td','dsh','lsh','uh','uh03','ref','tpuh'],'C':['cat','ltp','sig','env','uh','uh03','ref'],'D':['cat','ltp','sig','env','td','lsh','uh','uh03','ref'],'E':['cat','ltp','sig','env','lsh','uh03','ref'],'F':['cat','ltp','sig','lsh','td','uh','uh03','ref'],'G':['cat','ltp','sig','env','cape','lsh','dsh','uh','uh03','ref']}
rep(D,D.score,'today')
for k,c in V.items():
    P=cv(c); rep(D,.5*logit(P[:,0])+.5*logit(P[:,1]),k)
    m=[fit(c,t,np.ones(len(D),bool)) for t in('tor','sev')]; print('    ',{x:(round(a,2),round(b,2)) for x,a,b in zip(c,m[0].coef_[0],m[1].coef_[0])})
# today's odds on the past: the app's formula without radar
def lclT(l): return np.where(l<1000,1,np.where(l>2000,0,(2000-l)/1000))
b=D.shr6.fillna(D.dsh)*.5144; stp=np.maximum(0,D.cape/1500*lclT(D.lcl)*np.maximum(0,D.srh1)/150*np.where(b<12.5,0,np.minimum(b,30)/20)*np.where(D.cin<50,1,np.where(D.cin>200,0,(200-D.cin)/150)))
m=np.where(stp<.5,.5,np.where(stp<1,.8,np.where(stp<3,1+(stp-1)*.15,np.where(stp<6,1.3+(stp-3)*.1,1.8)))); spc=np.where(D.tp>0,D.tp,1)
P=picks(D,D.score); i=np.array([p[0] for p in P])
for mul in (1,1.56):
    a=np.clip(spc*m*mul,.5,np.minimum(45,spc*2.2*max(1,mul))); g=pd.DataFrame({'p':a[i],'y':D.tor.values[i]}); print('today odds x',mul,'on top-5 picks: said',g.p.mean().round(2),'got',(g.y.mean()*100).round(2)); print((g.groupby(pd.cut(g.p,[0,1,2,5,10,20,45])).agg(n=('y','size'),said=('p','mean'),got=('y',lambda x:x.mean()*100))).round(1).to_string())
