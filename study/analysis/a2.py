from load import *
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from sklearn.pipeline import make_pipeline
from sklearn.ensemble import HistGradientBoostingClassifier as HGB
L=lambda x:np.log1p(np.maximum(x,0))
X=pd.DataFrame({'spc':D.spc,'cat':D['cat'],'ltp':L(D.tp),'sig':D.sig,'env':D.env,'comp':np.sqrt(D.comp),'cape':np.sqrt(D.cape),'cin':np.minimum(D.cin,300),'td':D.tdF,'dsh':D.dsh,'lsh':D.lsh,
 'mlcape':np.sqrt(D.mlcape),'srh1':np.sqrt(np.clip(D.srh1,0,None)),'srh3':np.sqrt(np.clip(D.srh3,0,None)),'shr1':D.shr1,'shr6':D.shr6,'lcl':np.minimum(D.lcl,2500),'lr75':D.lr75,'pwat':D.pwat,'li':D.li,'pbl':D.pbl,
 'mxsrh1':np.sqrt(np.clip(D.mx_srh1,0,None)),'mxml':np.sqrt(D.mx_mlcape),'stp':np.sqrt(np.clip(D.mx_stp,0,None)),'uh':L(D.mx_uh),'uh03':L(D.mx_uh03),'ref':np.clip(D.mx_ref,0,75)})
X['tpstp']=X.ltp*X.stp; X['tpuh']=X.ltp*X.uh03
base=['spc','cat','ltp','sig','env','comp','cape','cin','td','dsh','lsh']; new=['mlcape','srh1','srh3','shr1','shr6','lcl','lr75','pwat','li','pbl','mxsrh1','mxml','stp']; uh=['uh','uh03','ref']
sets={'today score':None,'reweight same ingredients':base,'+ new ingredients':base+new+['tpstp'],'+ simulated storms too':base+new+['tpstp']+uh+['tpuh'],'spc + simulated storms only':['spc','cat','ltp','sig']+uh}
w=1/D.groupby('di').di.transform('size')*80; w=np.minimum(w,2)
def cv(cols,kind='lr'):
    P=np.zeros((len(D),2))
    for y in sorted(D.year.unique()):
        tr=(D.year!=y).values;te=~tr
        for j,t in enumerate(('tor','sev')):
            m=make_pipeline(StandardScaler(),LogisticRegression(C=.05,max_iter=400)) if kind=='lr' else HGB(max_iter=150,learning_rate=.05,max_leaf_nodes=12,min_samples_leaf=300,l2_regularization=20)
            m.fit(X.loc[tr,cols],D[t][tr],**({'logisticregression__sample_weight':w[tr]} if kind=='lr' else {'sample_weight':w[tr]})); P[te,j]=m.predict_proba(X.loc[te,cols])[:,1]
    return P
from sklearn.metrics import log_loss
logit=lambda p:np.log(p/(1-p)); out={}
for n,c in sets.items():
    if c is None: rep(D,D.score,n); continue
    P=out[n]=cv(c); s=.5*logit(P[:,0])+.5*logit(P[:,1]); rep(D,s,n); print('   ','logloss tor %.5f sev %.5f'%(log_loss(D.tor,P[:,0]),log_loss(D.sev,P[:,1])))
P=out['trees']=cv(sets['+ simulated storms too'],'t'); rep(D,.5*logit(P[:,0])+.5*logit(P[:,1]),'trees, everything'); print('    logloss tor %.5f sev %.5f'%(log_loss(D.tor,P[:,0]),log_loss(D.sev,P[:,1])))
import pickle; pickle.dump({k:v for k,v in out.items()},open('out.pkl','wb'))
