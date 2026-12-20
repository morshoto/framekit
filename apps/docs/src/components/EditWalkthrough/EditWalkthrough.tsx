'use client';

import { useEffect, useRef, useState } from 'react';
import { coffee, download, forest, fps, frames, locate, shots, sourceAt } from './timeline';
import styles from './EditWalkthrough.module.scss';

export type EditWalkthroughProps = { locale: 'en' | 'ja' };
type Playback = { start: number; end: number; rate: number; muted: boolean; shot?: number; forest?: boolean };
const speech = {
  url: 'https://upload.wikimedia.org/wikipedia/commons/3/30/LibriVox_-_Everrett_Copy_of_the_Gettysburg_Address_-_Michael_Scherer.ogg',
  size: 1139395, hash: '4b2bb9fcf02679c46f2f9d8f2faa9cab615dfb68c5988038d494057869496f22',
};
const stamp = (time: number) => time.toFixed(3);
const cut = (index: number): Playback => {
  const s = shots[index];
  return { shot: index, start: sourceAt(s, s.frame), end: sourceAt(s, s.end), rate: s.rate, muted: s.mute };
};

export function EditWalkthrough({ locale }: EditWalkthroughProps) {
  const t = (en: string, ja: string) => locale === 'ja' ? ja : en;
  const [selected, select] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [gallery, setGallery] = useState<string[]>([]);
  const [playing, setPlaying] = useState(false);
  const [message, setMessage] = useState('');
  const [position, setPosition] = useState(0);
  const [clip, setClip] = useState<Playback>(cut(0));
  const [spoken, setSpoken] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const blobs = useRef(new Map<string, string>());
  const active = useRef<AbortController | null>(null);
  const tick = useRef(0);
  const context = useRef<AudioContext | null>(null);
  const buffer = useRef<AudioBuffer | null>(null);
  const voice = useRef<AudioBufferSourceNode | null>(null);
  const film = clip.shot !== undefined;
  const duration = film ? frames/fps : clip.end - clip.start;
  const shot = shots[selected];
  const error = t('Playback unavailable. Check your connection and WebM or Ogg support. The transcript and ranges are below.',
    '再生できません。接続と WebM・Ogg への対応をご確認ください。下に時間と書き起こしがあります。');

  function stop() {
    active.current?.abort();
    cancelAnimationFrame(tick.current);
    if (video.current?.src) video.current.pause();
    voice.current?.stop();
    voice.current = null;
  }
  function pause() {
    stop();
    setPlaying(false);
    setSpoken('');
    setMessage('');
  }
  useEffect(() => {
    const urls = blobs.current;
    const hide = () => { if (document.hidden) pause(); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      stop();
      urls.forEach(url => URL.revokeObjectURL(url));
      urls.clear();
      void context.current?.close();
    };
  }, []);

  // Decode one small still per shot from the already verified local blob.
  // There is no second playing video and no gallery request on page load.
  const coffeeUrl = blobs.current.get(coffee.url);
  useEffect(() => {
    if (!coffeeUrl) return;
    const decoder = document.createElement('video');
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 135;
    const paint = canvas.getContext('2d');
    if (!paint) return;
    let index = 0;
    const stills: string[] = [];
    const seekMiddle = () => {
      const s = shots[index];
      decoder.currentTime = sourceAt(s, (s.frame + s.end) / 2);
    };
    decoder.muted = true;
    decoder.playsInline = true;
    decoder.preload = 'auto';
    decoder.onloadedmetadata = seekMiddle;
    decoder.onseeked = () => {
      paint.drawImage(decoder, 0, 0, canvas.width, canvas.height);
      stills.push(canvas.toDataURL('image/jpeg', .82));
      if (++index < shots.length) seekMiddle();
      else setGallery(stills);
    };
    decoder.src = coffeeUrl;
    return () => {
      decoder.onseeked = decoder.onloadedmetadata = null;
      decoder.removeAttribute('src');
      decoder.load();
    };
  }, [coffeeUrl]);

  function begin() {
    pause();
    const request = new AbortController();
    active.current = request;
    return request.signal;
  }

  async function show(segment: Playback, offset = 0, play = true) {
    const player = video.current!;
    const signal = begin();
    const asset = segment.forest ? forest : coffee;
    const index = segment.shot;
    const output = index === undefined ? 0 : shots[index].frame/fps;
    setClip(segment);
    if (index !== undefined) select(index);
    setPosition(output + offset);
    try {
      let url = blobs.current.get(asset.url);
      if (!url) {
        setMessage(t('Loading and verifying the source…', '素材を読み込み、照合しています…'));
        const bytes = await download(asset, signal);
        if (signal.aborted) return;
        url = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
        blobs.current.set(asset.url, url);
      }
      if (player.src !== url || player.readyState < 1) {
        await new Promise<void>((resolve, reject) => {
          player.onloadedmetadata = () => resolve();
          player.onerror = reject;
          signal.addEventListener('abort', reject, { once: true });
          player.src = url;
        });
      }
      if (signal.aborted) return;
      setLoaded(true);
      player.currentTime = segment.start + offset * segment.rate;
      player.playbackRate = segment.rate;
      player.muted = segment.muted;
      setMessage('');
      if (!play) return;
      await player.play();
      if (signal.aborted) return;
      setPlaying(true);
      const advance = () => {
        if (signal.aborted) return;
        if (player.error || player.ended) { pause(); setMessage(error); return; }
        if (!player.seeking && player.currentTime >= segment.end) {
          if (index !== undefined && index + 1 < shots.length) void show(cut(index + 1));
          else { pause(); setPosition(index === undefined ? segment.end - segment.start : frames/fps); }
          return;
        }
        if (!player.seeking) setPosition(output + Math.max(0, player.currentTime - segment.start) / segment.rate);
        tick.current = requestAnimationFrame(advance);
      };
      advance();
    } catch {
      if (signal.aborted) return;
      pause();
      setMessage(player.readyState ? t('Press Play to continue.', '再生を押して続けてください。') : error);
    }
  }

  function seek(seconds: number, play: boolean) {
    const next = seconds >= duration ? (play ? 0 : duration - 1/fps) : seconds;
    if (!film) return void show(clip, next, play);
    const index = locate(next * fps);
    void show(cut(index), next - shots[index].frame / fps, play);
  }

  async function listen(phrase: boolean) {
    const signal = begin();
    const label = phrase ? t('Selected phrase', '選んだフレーズ') : t('Original passage', '元の音声');
    setSpoken(label);
    try {
      const audio = context.current ??= new AudioContext();
      await audio.resume();
      if (!buffer.current) {
        const data = await download(speech, signal);
        if (signal.aborted) return;
        buffer.current = await audio.decodeAudioData(data);
      }
      if (signal.aborted) return;
      const source = audio.createBufferSource();
      source.buffer = buffer.current;
      source.connect(audio.destination);
      source.onended = () => { if (voice.current === source) { voice.current = null; setSpoken(''); } };
      voice.current = source;
      source.start(0, phrase ? 25 : 22.6, phrase ? 3.55 : 11.6);
    } catch {
      if (!signal.aborted) { pause(); setSpoken(error); }
    }
  }

  return <div className={styles.demo}>
    <div className={styles.screen}>
      <video ref={video} playsInline preload="auto" aria-label={t('Coffee film and source viewer', 'コーヒー映像と素材のプレーヤー')} />
      {!loaded && <div className={styles.cover}>
        <span>01 — 04　 /　 00:15</span>
        <strong>{t('From bean to cup', '豆から、一杯へ。')}</strong>
        <button onClick={() => seek(position, true)}>{position ? t('▶ Play from this shot', '▶ ここから再生') : t('▶ Play the film', '▶ 本編を再生')}</button>
      </div>}
    </div>
    <div className={styles.controls}>
      <button onClick={() => playing ? pause() : seek(position, true)}>{playing ? t('Pause', '一時停止') : t('Play', '再生')}</button>
      <input type="range" aria-label={t('Playback position', '再生位置')} min={0} max={duration} step={1/fps}
        value={Math.min(position, duration)} onChange={e => seek(Number(e.target.value), playing)} />
      <span>{position.toFixed(1)} / {duration.toFixed(1)} s</span>
      <button onClick={() => void show(cut(0))}>{t('Film from start', '本編の最初から')}</button>
    </div>
    <div role="status">{message || (film ? t('Film', '本編') + ' · ' + shots[clip.shot!][locale][0]
      : t('Original', '素材') + ' · ' + stamp(clip.start) + '–' + stamp(clip.end) + ' s')}</div>
    <div className={styles.shots}>
      {shots.map((s, i) => <button key={s.frame} aria-pressed={selected === i} onClick={() => {
        select(i);
        if (loaded) void show(cut(i), 0, false);
        else { pause(); setClip(cut(i)); setPosition(s.frame/fps); }
      }}>
        {gallery[i] && <img src={gallery[i]} alt="" width={240} height={135} />}
        <b>0{i+1}　{s[locale][0]}</b>
        <span>{stamp(s.frame/fps)}–{stamp(s.end/fps)} s</span>
      </button>)}
    </div>
    <div className={styles.detail}>
      <strong>{t('Source', '元映像')}　{stamp(sourceAt(shot, shot.frame))}–{stamp(sourceAt(shot, shot.end))} s</strong>
      <div>{shot.rate}× · {shot.mute ? t('Muted', '消音') : t('Location sound', '現場音')}</div>
      <p>{shot[locale][1]}</p>
      <div className={styles.actions}>
        <button onClick={() => void show(cut(selected))}>{t('Play from this cut', 'ここから本編を再生')}</button>
        <button onClick={() => void show({ ...cut(selected), shot: undefined, rate: 1, muted: false })}>{t('Play selection at 1×', '採用区間を等速で再生')}</button>
        <button onClick={() => void show({ start: shot.from, end: shot.to, rate: 1, muted: false })}>
          {t('With context', '前後も再生')} · {shot.from}–{shot.to} s
        </button>
      </div>
    </div>
    <details>
      <summary>{t('Left out of the film', '使わなかった素材')}</summary>
      <p>{t('A second view of grinding repeats the opening. A forest walk takes us away from the coffee.', '別テイクの豆挽きは冒頭と重なるため、森の散歩はコーヒーの流れから外れるために省きました。')}</p>
      <div className={styles.actions}>
        <button onClick={() => void show({start: 15.25, end: 24.5, rate: 1, muted: false})}>{t('Another grind', '別の豆挽き')} · 15.25–24.5 s</button>
        <button onClick={() => void show({start: 6.1, end: 10.3, rate: 1, muted: true, forest: true})}>{t('Forest walk', '森の散歩')} · 6.1–10.3 s</button>
      </div>
    </details>
    <h3>{t('Listen across a cut', '切り出した声を聴き比べる')}</h3>
    <p>{t('“Keep only the phrase from ‘our fathers’ through ‘a new nation’ in this reading of the Gettysburg Address.”',
      '「ゲティスバーグ演説の朗読から、our fathers で始まり a new nation で終わる部分だけ残してください」')}</p>
    <div className={styles.transcript} lang="en">
      Four score and seven years ago, <mark>our fathers brought forth upon this continent a new nation,</mark> conceived in liberty, and dedicated to the proposition that all men are created equal.
    </div>
    <div className={styles.actions}>
      <button onClick={() => void listen(false)}>{t('Original passage', '元の音声')} · 22.60–34.20 s</button>
      <button onClick={() => void listen(true)}>{t('Selected phrase', '選んだフレーズ')} · 25.00–28.55 s</button>
      <button onClick={pause}>{t('Stop', '停止')}</button>
    </div>
    <div role="status">{spoken}</div>
  </div>;
}
