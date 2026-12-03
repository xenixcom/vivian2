"""Offline natural-audio characterization. Never modify fixtures or production analyzer."""
import hashlib,json,math,random,subprocess,tempfile,wave
from pathlib import Path
from array import array
ROOT=Path(__file__).resolve().parents[1]
ASSETS=ROOT/'test/core/assets/natural/v1'
RATE=44100
def read(p):
    with wave.open(str(p),'rb') as w:
        assert (w.getframerate(),w.getnchannels(),w.getsampwidth(),w.getnframes())==(RATE,2,2,264600)
        x=array('h');x.frombytes(w.readframes(w.getnframes()))
    return x
def save(p,x,rate=RATE):
    with wave.open(str(p),'wb') as w:
        w.setnchannels(2);w.setsampwidth(2);w.setframerate(rate);w.writeframes(x.tobytes())
def clip(v):return max(-32768,min(32767,round(v)))
def compare(ref,p,ch):
    r=subprocess.run(['node',str(ROOT/'test/core/audio.ts'),'check',str(ref),str(p),'--channel',str(ch)],capture_output=True,text=True,timeout=30)
    if not r.stdout.strip():
        if r.returncode==1 and 'No sustained audio content' in r.stderr:return {'status':'NO_CONTENT','errors':['No sustained audio content']}
        raise RuntimeError('Unexpected analyzer exit '+str(r.returncode)+': '+r.stderr[:200])
    j=json.loads(r.stdout);assert r.returncode==(1 if j['status']=='FAIL' else 0)
    return {k:j[k] for k in ('status','errors','warnings','measurement')}
def emit(ref,p,name,group,**meta):
    for ch in (0,1):
        print('NAT_CASE',json.dumps(dict(reference=ref.name,case=name,group=group,channel=ch,**meta,**compare(ref,p,ch)),separators=(',',':')),flush=True)
def resample(x,rate):
    # Linear interpolation for controlled rate-change fixture; not production SRC.
    n=len(x)//2;y=array('h')
    for i in range(round(n*rate/RATE)):
        pos=i*RATE/rate;a=min(n-1,int(pos));b=min(n-1,a+1);f=pos-a
        y.extend(clip(x[2*a+c]*(1-f)+x[2*b+c]*f) for c in (0,1))
    return y
def main():
    m=json.loads((ASSETS/'manifest.json').read_text());assert len(m['samples'])==6
    refs=[];xs=[]
    for s in m['samples']:
        p=ASSETS/s['name'];assert p.stat().st_size==s['bytes']
        assert hashlib.sha256(p.read_bytes()).hexdigest()==s['sha256']
        refs.append(p);xs.append(read(p))
        print('FIXTURE_SHA256_PASS',p.name,s['sha256'],flush=True)
    assert hashlib.sha256((ROOT/'test/core/audio.ts').read_bytes()).hexdigest()=='06d483ee4d16e95963e0e24864bb03eb25ea494b350a1da0c6fcc0c6490bce71'
    count=0
    with tempfile.TemporaryDirectory() as d:
        p=Path(d)/'candidate.wav'
        for k,(ref,x) in enumerate(zip(refs,xs)):
            n=len(x)//2
            def trial(name,group,y,rate=RATE,**meta):
                nonlocal count
                save(p,y,rate);emit(ref,p,name,group,**meta);count+=2
            emit(ref,ref,'exact','same');count+=2
            for j,q in enumerate(refs):
                if j!=k:emit(ref,q,'other_'+str(j+1),'different');count+=2
            trial('resample_48000','same',resample(x,48000),48000)
            trial('padding_137_219ms','same',array('h',[0])*(6042*2)+x+array('h',[0])*(9658*2))
            trial('gain_0.5','same',array('h',(clip(v*.5) for v in x)))
            trial('gain_0.8','same',array('h',(clip(v*.8) for v in x)))
            for db in (40,20,10):
                rng=random.Random(17);sigma=[math.sqrt(sum(v*v for v in x[c::2])/n)*10**(-db/20) for c in (0,1)]
                trial('noise_'+str(db),'same_degraded',array('h',(clip(v+rng.gauss(0,sigma[i%2])) for i,v in enumerate(x))),snr_db=db)
            y=x[:];y[n]=26214;y[n+1]=-26214;trial('impulse_1frame','same_degraded',y)
            for width in (44,220,672,882,2205):
                for pct in (5,10,15):
                    for seed in (1,2):
                        rng=random.Random(seed);blocks=max(1,round(n*pct/100/width));cell=(n-8820)//blocks
                        assert cell>=width
                        y=x[:]
                        for i in range(blocks):
                            at=4410+i*cell+rng.randrange(cell-width+1)
                            y[2*at:2*(at+width)]=array('h',[0])*(2*width)
                        trial(f'zeros_{width}_{pct}_{seed}','same_degraded',y,zero_fraction=blocks*width/n,block_frames=width)
            for pct in (5,10,25,50):
                width=round(n*pct/100);at=(n-width)//2;y=x[:];y[2*at:2*(at+width)]=xs[(k+1)%6][2*at:2*(at+width)]
                trial('replace_'+str(pct),'mixed',y,replaced_fraction=width/n)
            trial('reverse_time','different',array('h',(v for i in range(n-1,-1,-1) for v in x[2*i:2*i+2])))
            y=x[:];y[0::2]=x[1::2];y[1::2]=x[0::2];trial('swap_LR','channel_control',y)
            y=x[:];y[1::2]=x[0::2];trial('duplicate_L','channel_control',y)
            trial('silence','different',array('h',[0])*len(x))
    assert count==6*(1+5+4+3+1+30+4+1+2+1)*2
    print('NATURAL_R2_COMPLETE',count,flush=True)
if __name__=='__main__':main()
