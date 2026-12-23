import json,base64,gzip,csv,glob,sys,math
S=json.load(open(sys.argv[1]));b=base64.b64decode(S['uh']);day=sys.argv[2];print(day,S['run'],S['hours'],S['to'])
xs=[];ys=[]
for f in glob.glob('parts/part-*.csv.gz'):
    for r in csv.DictReader(gzip.open(f,'rt')):
        if r['day']!=day: continue
        y=round((float(r['lat'])-S['la0'])/S['d']);x=round((float(r['lon'])-S['lo0'])/S['d']);xs.append(math.exp(b[y*S['nx']+x]/40)-1);ys.append(float(r['mx_uh03']))
import numpy as np
a,c=np.log1p(xs),np.log1p(ys);print(len(a),'spots; correlation %.3f; median app %.1f study %.1f; mean log diff %.3f'%(np.corrcoef(a,c)[0,1],np.median(xs),np.median(ys),(a-c).mean()));print([(round(p,1),q) for p,q in list(zip(xs,ys))[::max(1,len(xs)//8)]])
