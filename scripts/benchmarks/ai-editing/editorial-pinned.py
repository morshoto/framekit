#!/usr/bin/env python3
"""Retrieve only the required Parquet row groups at pinned Hub commits."""
import hashlib
import json
import re
import sys
from pathlib import Path


def source_url(item):
    dataset = item.get('dataset', '')
    revision = item.get('revision', '')
    path = item.get('parquetPath', '')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*', dataset):
        raise ValueError('invalid dataset')
    if not re.fullmatch(r'[a-f0-9]{40}', revision):
        raise ValueError('invalid revision')
    if not re.fullmatch(r'data/[A-Za-z0-9][A-Za-z0-9_.-]*\.parquet', path) or '..' in path:
        raise ValueError('invalid pinned Parquet path')
    return f'https://huggingface.co/datasets/{dataset}/resolve/{revision}/{path}'


def locate_row_group(sizes, row):
    if not isinstance(row, int) or isinstance(row, bool) or row < 0:
        raise ValueError('invalid row')
    offset = 0
    for group, size in enumerate(sizes):
        if not isinstance(size, int) or size < 0:
            raise ValueError('invalid row-group size')
        if row < offset + size:
            return group, row - offset
        offset += size
    raise ValueError('row outside pinned Parquet file')


def validated_audio(item, row):
    data = row.get('audio', {}).get('bytes')
    if not isinstance(data, bytes) or hashlib.sha256(data).hexdigest() != item.get('sha256'):
        raise ValueError('audio digest mismatch')
    return data


def validated_reference(item, row):
    reference = {key: value for key, value in row.items() if key != 'audio'}
    encoded = json.dumps(reference, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()
    if hashlib.sha256(encoded).hexdigest() != item.get('referenceSha256'):
        raise ValueError('reference digest mismatch')
    return reference


def download(output):
    try:
        import fsspec
        import pyarrow.parquet as pq
    except ImportError as error:
        raise SystemExit('Install the pinned benchmark dependencies from editorial-requirements.txt') from error
    manifest = json.loads(Path(__file__).with_name('editorial-subset.json').read_text())
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.mkdir()
    files = {}
    for item in manifest['items']:
        url = source_url(item)
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', item['filename']) or '..' in item['filename']:
            raise ValueError('invalid output filename')
        files.setdefault(url, []).append(item)
    saved = []
    for url, items in files.items():
        # HTTP range reads avoid fetching unrelated Parquet row groups. If the server
        # cannot provide range reads, fsspec fails rather than silently reading a dataset.
        with fsspec.open(url, 'rb', block_size=2**20, cache_type='none', client_kwargs={'trust_env': True}) as stream:
            parquet = pq.ParquetFile(stream)
            sizes = [parquet.metadata.row_group(i).num_rows for i in range(parquet.num_row_groups)]
            groups = {}
            for item in items:
                group, row = locate_row_group(sizes, item['fileRow'])
                groups.setdefault(group, []).append((item, row))
            for group, selected in groups.items():
                table = parquet.read_row_group(group)
                for item, row_number in selected:
                    row = table.slice(row_number, 1).to_pylist()[0]
                    data = validated_audio(item, row)
                    reference = validated_reference(item, row)
                    with (output / item['filename']).open('xb') as destination:
                        destination.write(data)
                    saved.append({**item, 'reference': reference})
    ordered = {item['filename']: index for index, item in enumerate(manifest['items'])}
    saved.sort(key=lambda item: ordered[item['filename']])
    with (output / 'references.json').open('x') as destination:
        json.dump({'version': 1, 'datasets': manifest['datasets'], 'samples': saved}, destination, indent=2)
        destination.write('\n')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('Usage: python3 editorial-pinned.py NEW_OUTPUT_DIRECTORY')
    download(sys.argv[1])
