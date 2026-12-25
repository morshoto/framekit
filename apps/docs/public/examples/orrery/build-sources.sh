#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
i=0
mkdir -p tutorial
for shot in wide detail overhead; do
  ffmpeg -nostdin -v error -framerate 24 -start_number "$i" -i 'frames/%04d.png' -i "$shot.wav" -t 4 -map 0:v -map 1:a -c:v libx264 -threads 4 -preset medium -crf 13 -pix_fmt yuv420p -c:a aac -b:a 256k -ar 48000 -movflags +faststart "tutorial/$shot.mp4"
  ffprobe -v error -select_streams v:0 -count_frames -show_entries stream=width,height,nb_read_frames,r_frame_rate,duration -of csv=p=0 "tutorial/$shot.mp4"
  i=$((i+96))
done
cd tutorial
shasum -a 256 wide.mp4 detail.mp4 overhead.mp4 > sources.sha256
