// Output frame intervals are half-open. Keep the source offsets as edited
// frames, so the two double-speed takes never round to centiseconds.
export const fps = 24;
export const frames = 360;
export const shots = [
  { frame: 0, end: 98, from: 30.5, to: 35.5, offset: 11, rate: 1, mute: true,
    en: ['Grind', 'Start on the turning handle. Drop the still lead-in and the pause at the end.'],
    ja: ['豆を挽く', 'ハンドルが回るところから始め、前後の動きが止まる部分を省きました。'] },
  { frame: 98, end: 192, from: 170, to: 190, offset: 22, rate: 2, mute: false,
    en: ['Brew', 'Keep the rise of the coffee in the moka pot. Skip the wait and the repeated view.'],
    ja: ['抽出する', 'モカポットにコーヒーが湧き上がるところを残し、待ち時間と重複した映像を省きました。'] },
  { frame: 192, end: 324, from: 261, to: 273, offset: 0, rate: 2, mute: false,
    en: ['Pour', 'Include the tilt before the first stream of coffee. Leave out the last second after the pour.'],
    ja: ['注ぐ', '注ぎ始めを切らないよう、ポットを傾けるところから残しました。注ぎ終えた後の最後の1秒は省いています。'] },
  { frame: 324, end: frames, from: 286.6, to: 293, offset: 102, rate: 1, mute: true,
    en: ['Serve', 'Close on the finished cup. Omit the longer setup and cut before the camera moves away.'],
    ja: ['仕上がり', '完成した一杯で締めくくります。準備の時間を省き、カメラが離れる前に切りました。'] },
];
export type Shot = typeof shots[number];
export const locate = (frame: number) => shots.findIndex(s => frame >= s.frame && frame < s.end);
export const sourceAt = (s: Shot, frame: number) => s.from + (s.offset + frame - s.frame) * s.rate / fps;

const file = 'Brewing_Coffee_with_Moka_Alessi_and_Peugeot_Bresil_Mill_-_ASMR_Coffee_Making.webm';
const host = 'https://upload.wikimedia.org/wikipedia/commons/';
export const coffee = {
  url: host + 'transcoded/c/c5/' + file + '/' + file + '.480p.vp9.webm',
  size: 16522452, hash: 'b1ba1e9c8d04f4cb1a83eef82bcd1019fd3d22cbb27080404e264e10919aa168',
};
export const forest = {
  url: host + 'e/ec/Forest_walking_and_outdoor_cooking_slovenia.webm',
  size: 12000001, hash: '3dc34649aa6026638f051e0a6fbf263355f2305c11fa29f97be54e56112a3a38',
};

export async function verifyBytes(bytes: ArrayBuffer, size: number, hash: string) {
  if (bytes.byteLength !== size) throw Error('Unexpected size');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== hash) throw Error('Changed media');
  return bytes;
}

export async function download(asset: typeof coffee, signal: AbortSignal) {
  const partial = asset === forest;
  const response = await fetch(asset.url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: partial ? { Range: 'bytes=0-' + (asset.size - 1) } : {} });
  if (response.status !== (partial ? 206 : 200) || !response.body) throw Error('Unavailable source');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(asset.size);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally { await reader.cancel(); }
  return verifyBytes(bytes.buffer.slice(0, offset), asset.size, asset.hash);
}
