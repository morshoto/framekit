import json,hashlib,subprocess,sys,math
from pathlib import Path
import numpy as np
if not __debug__:
    raise RuntimeError("Run without Python optimization so all verification checks are enabled")
folder=Path(sys.argv[1]).resolve()
inputs=folder.parent
ev=json.loads((folder/'evidence.json').read_text())
movie=folder/'orrery.mp4'
def hashfile(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def ff(*args):
 return subprocess.check_output(['ffmpeg','-nostdin','-loglevel','error','-threads','2',*args])
def probe(path):
 return json.loads(subprocess.check_output(['ffprobe','-v','error','-count_frames','-show_entries','stream=codec_type,codec_name,width,height,r_frame_rate,nb_read_frames,duration,channels,sample_rate:format=duration','-of','json',path]))
def frames(path):
 return np.frombuffer(ff('-i',path,'-map','0:v:0','-vf','scale=160:90','-pix_fmt','rgb24','-f','rawvideo','-'),dtype='uint8').reshape(-1,90,160,3)
def audio(path):
 return np.frombuffer(ff('-i',path,'-map','0:a:0','-ar','48000','-ac','1','-f','f32le','-'),dtype='<f4')
assert ev['status']=='passed' and ev['outputSha256']==hashfile(movie) and ev['after']==ev['preview']
p=probe(movie); v,a=p['streams'];assert (v['codec_name'],v['width'],v['height'],v['nb_read_frames'],v['r_frame_rate'])==('h264',1280,720,'216','24/1')
assert abs(float(p['format']['duration'])-9)<.001 and a['codec_name']=='aac' and a['sample_rate']=='48000'
out=frames(movie);song=audio(movie);comparison=[];reference=[];sounds=[]
for i,id in enumerate(['wide','detail','overhead']):
 path=inputs/(id+'.mp4')
 assert hashfile(path)==ev['sources'][path.name]
 tiles=frames(path)
 assert len(tiles)==96
 reference.append(tiles[12:84]);sounds.append(audio(path)[24000:168000])
 assert ev['preview'][i]==dict(id=id,source=12,start=72*i,length=72)
expected=np.concatenate(reference);sound=np.concatenate(sounds)
assert expected.shape==out.shape
diff=np.abs(expected.astype('float32')-out)
score=diff.mean((1,2,3))
assert score.max()<6,score.max()
pts=json.loads(subprocess.check_output(['ffprobe','-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=best_effort_timestamp_time','-of','json',movie]))['frames']
maxerr=max(abs(float(f['best_effort_timestamp_time'])-i/24) for i,f in enumerate(pts))
assert len(pts)==216 and maxerr<.000001
# Raw per-frame changes expose frozen shots in the Blender footage.
changes=np.abs(out[1:].astype('float32')-out[:-1]).mean((1,2,3))
assert np.count_nonzero(changes>.25)>=210
correlations=[float(np.corrcoef(sound[i:i+144000],song[i:i+144000])[0,1]) for i in (0,144000,288000)]
if not all(math.isfinite(c) and c > .99 for c in correlations):
    raise ValueError(f"Invalid per-shot audio correlation: {correlations}")
report={'build':ev['build'],'outputSha256':hashfile(movie),'format':p,'matchedFrames':int(len(score)),'maxAbsPtsErrorSeconds':maxerr,'meanRGBError':float(score.mean()),'worstFrameMeanRGBError':float(score.max()),'boundaryFrameErrors':{str(i):float(score[i]) for i in (0,71,72,143,144,215)},'movingFramePairs':int(np.count_nonzero(changes>.25)),'shotAudioCorrelation':correlations,'unchangedInputs':3,'nodeConnectAttempts':ev['nodeConnectAttempts']}
(folder/'verification.json').write_text(json.dumps(report,indent=2))
print('ffprobe     1280 x 720   /   H.264 + AAC')
print('Timing      216 frames   /   24 fps   /   9.00 s')
print('Picture     216 / 216 source frames matched')
print('Audio       minimum correlation %.5f'%min(correlations))
print('Integrity   3 / 3 input hashes unchanged')
