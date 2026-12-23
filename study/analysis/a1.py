from load import *
print(D.shape,D.di.nunique(),'days; tornado spots',D.tor.sum(),'severe spots',D.sev.sum(),'days w tornado spot',D.groupby('di').tor.max().sum()); print(D.groupby('year').agg(days=('di','nunique'),spots=('di','size'),tor=('tor','mean'),sev=('sev','mean'))); print(D.isna().mean()[lambda x:x>0].round(3).to_dict())
F=['score','spc','cat','tp','env','cape','cin','tdF','dsh','lsh','mlcape','mlcin','srh1','srh3','shr1','shr6','lcl','lr75','pwat','li','pbl','mx_srh1','mx_mlcape','mx_stp','mx_uh','mx_uh03','mx_ref']
print('\nwithin-day: how often a spot that got it had the higher value (0.5 = no help)'); R=[(f,dayauc(D.di,D[f].fillna(D[f].median()),D.tor)[0],dayauc(D.di,D[f].fillna(D[f].median()),D.sev)[0]) for f in F]
for f,a,b in sorted(R,key=lambda x:-abs(x[1]-.5)): print(f"{f:10s} tornado {a:.3f}  severe {b:.3f}")
rep(D,D.score,'today score'); rep(D,D.spc,'SPC only'); rep(D,D.env,'environment only'); rng=np.random.default_rng(0); rep(D,rng.random(len(D)),'random')
