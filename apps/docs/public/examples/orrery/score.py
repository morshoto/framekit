"""Synthesize a nine-second music-box phrase with half-second handles at each cut."""
from pathlib import Path
import wave, numpy as np
root=Path(__file__).resolve().parent
sr=48000
t=np.arange(sr*10)/sr-.5
y=np.zeros((len(t),2))
rng=np.random.default_rng(979)
def note(start,midi,level,pan,decay=1.1):
 u=t-start
 mask=(u>=0)&(u<4)
 x=u[mask]; hz=440*2**((midi-69)/12)
 sig=sum(a*np.sin(2*np.pi*hz*k*x)*np.exp(-x*k**.5/decay) for a,k in [(1,1),(.19,2.002),(.12,3.97),(.05,7.13)])
 sig*=(1-np.exp(-x/.005))*level
 y[mask]+=sig[:,None]*np.sqrt([1-pan,pan])
for j,chord in enumerate([(50,57,61,66),(47,54,57,62),(43,50,57,59),(45,52,57,61),(50,57,61,66),(50,57,62,66)]):
 for i,m in enumerate(chord):note(j*1.5+.04*i,m,.051,.25+.14*i,1.06)
for i,m in enumerate([78,81,85,88,86,81,78,74,73,76,81,85,83,78,76,73,78,81,85,90,86]):
 note(i*.375,m,.080 if i%4==0 else .047,.5+.25*np.sin(i*1.5),.48)
for n in range(18):
 k=int((.5+n*.5)*sr); x=np.arange(1800)/sr
 y[k:k+len(x)] += (np.sin(2*np.pi*(2700 if n%2 else 1900)*x)*.022+rng.normal(0,.016,len(x)))[:,None]*np.exp(-x[:,None]/.004)
y*=np.clip(t/.025,0,1)[:,None]*np.clip((9-t)/.92,0,1)[:,None]
y*=.52/abs(y).max()
for i,name in enumerate(['wide','detail','overhead']):
 with wave.open(str(root/(name+'.wav')),'wb') as f:
  f.setparams((2,2,sr,0,'NONE','NONE'))
  f.writeframes((y[sr*3*i:sr*(3*i+4)]*32767).astype('<i2').tobytes())
