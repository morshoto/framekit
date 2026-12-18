#!/usr/bin/env python3
"""Run a local MLX Whisper configuration without downloading model assets."""
import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('audio', type=Path)
    parser.add_argument('model', type=Path, help='local model directory')
    parser.add_argument('output', type=Path, help='new JSON output file')
    parser.add_argument('--language', default='en')
    parser.add_argument('--initial-prompt', default=None)
    args = parser.parse_args()
    if args.output.exists():
        parser.error('output already exists')
    if not args.audio.is_file() or not args.model.is_dir() or not (args.model / 'config.json').is_file():
        parser.error('audio and local model configuration must exist')
    candidates = [args.model / 'weights.safetensors', args.model / 'weights.npz']
    weights = next((path for path in candidates if path.is_file()), None)
    if weights is None:
        parser.error('local model weights not found')
    initial = {'audio': sha256(args.audio), 'weights': sha256(weights), 'config': sha256(args.model / 'config.json')}
    os.environ['HF_HUB_OFFLINE'] = '1'
    import mlx_whisper
    options = {'path_or_hf_repo': str(args.model.resolve()), 'language': args.language, 'word_timestamps': True, 'verbose': False}
    if args.initial_prompt is not None:
        options['initial_prompt'] = args.initial_prompt
    result = mlx_whisper.transcribe(str(args.audio.resolve()), **options)
    final = {'audio': sha256(args.audio), 'weights': sha256(weights), 'config': sha256(args.model / 'config.json')}
    if final != initial:
        raise SystemExit('source or model bytes changed during transcription')
    words = [{'text': word['word'].strip(), 'start': word['start'], 'end': word['end'], 'confidence': word.get('probability')}
             for segment in result.get('segments', []) for word in segment.get('words', [])]
    report = {'version': 1, 'audioSha256': initial['audio'], 'modelWeightsFile': weights.name,
              'modelWeightsSha256': initial['weights'], 'modelConfigSha256': initial['config'],
              'backend': 'mlx-whisper', 'backendVersion': importlib.metadata.version('mlx-whisper'),
              'language': args.language, 'initialPrompt': args.initial_prompt, 'hypothesis': words,
              'warning': 'Local model identity is declared by file hash; transcription is not ground truth.'}
    with args.output.open('x', encoding='utf-8') as stream:
        json.dump(report, stream, indent=2)
        stream.write('\n')


if __name__ == '__main__':
    main()
