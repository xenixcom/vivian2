# Controlled fixtures for unchanged MiniTools audio.ts. Synthetic data only.
import array, hashlib, json, math, os, random, subprocess, sys, tempfile, wave
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
RATE=44100
N=RATE*3
def tone(f=440,rate=RATE,n=N,amp=.25):
    return [amp*math.sin(2*math.pi*f*i/rate) for i in range(n)]
def save(p,x,rate=RATE):
    a=array.array('h',(round(max(-1,min(32767/32768,v))*32768) for v in x))
    if sys.byteorder!='little':a.byteswap()
    with wave.open(str(p),'wb') as w:
        w.setnchannels(1);w.setsampwidth(2);w.setframerate(rate);w.writeframes(a.tobytes())
def run(ref,p):
    r=subprocess.run(['node',str(ROOT/'test/core/audio.ts'),'check',str(ref),str(p)],capture_output=True,text=True,timeout=30)
    if not r.stdout.strip():
        if r.returncode==1 and 'No sustained audio content' in r.stderr:return {'status':'NO_CONTENT','errors':['No sustained audio content']}
        raise RuntimeError('Unexpected analyzer exit '+str(r.returncode))
    j=json.loads(r.stdout);assert r.returncode==(1 if j['status']=='FAIL' else 0)
    return {k:j[k] for k in ('status','errors','warnings','measurement')}
def main():
    reference=ROOT/'test/core/assets/tone.wav'
    with wave.open(str(reference),'rb') as w:
        assert (w.getframerate(),w.getnchannels(),w.getsampwidth(),w.getnframes())==(48000,1,2,144000)
    original=ROOT/'test/core/audio.ts'
    print('ANALYZER_SHA256',hashlib.sha256(original.read_bytes()).hexdigest(),flush=True)
    cases=[]
    def add(name,group,x,rate=RATE,**meta):cases.append((name,group,x,rate,meta))
    x=tone()
    add('baseline_44100','same',x)
    add('baseline_48000','same',tone(440,48000,144000),48000)
    add('padding_137_219ms','same',[0]*6042+x+[0]*9658)
    for g in (.5,.8,.95,1.2):add('gain_'+str(g),'same',[v*g for v in x],gain=g)
    for ppm in (-5000,-1000,1000,5000):
        add('clock_'+str(ppm),'same',tone(440*(1+ppm/1e6),n=round(N/(1+ppm/1e6))),ppm=ppm)
    for db in (40,20,10,5,0):
        for seed in (1,2):
            rng=random.Random(seed);sigma=.25/math.sqrt(2)*10**(-db/20)
            add(f'noise_{db}dB_{seed}','same',[v+rng.gauss(0,sigma) for v in x],snr_db=db,seed=seed)
    for n in (1,10,50):
        rng=random.Random(31);y=x.copy()
        for i in rng.sample(range(1000,N-1000),n):y[i]=.8
        add('impulses_'+str(n),'same',y,count=n)
    # Equal-length silence substitution, no shifting of timeline. Keep endpoints intact.
    for width in (44,220,672,882,2205):
        for pct in (1,5,8,10,12,15,20):
            for seed in (1,2,3):
                count=max(1,round(N*pct/100/width))
                # Nonoverlap random placement in independent cells, avoid beginning/end.
                rng=random.Random(seed);cell=(N-2*RATE//10)//count
                if cell<width:continue
                y=x.copy()
                for i in range(count):
                    at=RATE//10+i*cell+rng.randrange(cell-width+1)
                    y[at:at+width]=[0.0]*width
                add(f'zeros_{width}_{pct}_{seed}','same_degraded',y,zero_fraction=count*width/N,block_frames=width,seed=seed)
    for f in (330,400,420,430,432,435,445,448,450,460,480,550,880,2000):
        add('wrong_tone_'+str(f),'different',tone(f),hz=f)
    for pct in (5,10,20,50):
        n=round(N*pct/100);at=(N-n)//2;y=x.copy();y[at:at+n]=tone(880,n=n)
        add('replacement_'+str(pct),'mixed',y,replaced_fraction=n/N)
    for pct in (5,10,20,50):
        n=round(N*pct/100);at=(N-n)//2;y=x.copy();y[at:at+n]=[0.0]*n
        add('contiguous_gap_'+str(pct),'same_degraded',y,zero_fraction=n/N)
    add('silence','different',[0.0]*N)
    rng=random.Random(2);add('noise_only','different',[rng.gauss(0,.1768) for _ in x])
    with tempfile.TemporaryDirectory() as d:
        p=Path(d)/'fixture.wav'
        for name,group,y,rate,meta in cases:
            save(p,y,rate)
            print('CASE',json.dumps({'name':name,'group':group,**meta,**run(reference,p)},separators=(',',':')),flush=True)
        # Feature sequence control: same total duration and global frequency inventory, reversed order.
        a=tone(440,n=RATE)+tone(880,n=RATE)+tone(660,n=RATE)
        b=tone(660,n=RATE)+tone(880,n=RATE)+tone(440,n=RATE)
        ref=Path(d)/'sequence.wav';save(ref,a)
        for name,y in [('sequence_exact',a),('sequence_reversed',b)]:
            save(p,y);print('CASE',json.dumps({'name':name,'group':'sequence',**run(ref,p)},separators=(',',':')),flush=True)
    print('CONTROLLED_ANALYSIS_COMPLETE',len(cases)+2,flush=True)
if __name__=='__main__':main()
