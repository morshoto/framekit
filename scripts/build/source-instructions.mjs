export function checkCommit(sha) {
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || /^0+$/.test(sha)) {
    throw new Error('Invalid release identity');
  }
}

export function sourceInstructions(sha) {
  checkCommit(sha);
  return `https://github.com/morshoto/framekit/tree/${sha}\npnpm install --frozen-lockfile\npnpm run build:package\n`;
}
