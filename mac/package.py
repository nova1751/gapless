#!/usr/bin/env python3
"""Package the Mac adaptation without building the Windows plugin."""
import json
import pathlib
import subprocess
import zipfile

root = pathlib.Path(__file__).resolve().parent
manifest = json.loads((root / 'manifest.json').read_text())
output = root.parent / 'dist' / f'gapless-player-mac-{manifest["version"]}.plugin'
output.parent.mkdir(exist_ok=True)
sources = [root.parent / 'shared' / 'audio-resources.js',
           root.parent / 'shared' / 'cache-worker.js',
           root.parent / 'shared' / 'playback-clock.js', root.parent / 'shared' / 'visual-pcm.js',
           root.parent / 'shared' / 'media-seek-coalescer.js',
           root.parent / 'shared' / 'mp3-demuxer.js',
           root.parent / 'shared' / 'webcodecs-decoder.js',
           root / 'native-cache.js', root / 'local-source.js', root / 'media-session.js',
           root.parent / 'windows/cache-coverage.js', root.parent / 'windows/native-cache-queue.js',
           root.parent / 'windows/pcm-cache.js', root.parent / 'windows/song-cache.js',
           root.parent / 'windows/seek-range.js', root.parent / 'windows/streaming.js',
           root / 'stream-control.js', root / 'native-source.js', root.parent / 'shared/native-cache-fill.js', root / 'player.js']
vendor = root.parent / 'vendor/crypto-js-4.2.0'
worker = '\n'.join(path.read_text(encoding='utf-8') for path in [vendor / 'core.js', vendor / 'md5.js', root.parent / 'shared/cache-worker-runtime.js'])
player_bundle = ('const gaplessMacBuild = ' + json.dumps({'version': manifest['version']}) + ';\n'
                 + 'globalThis.gaplessCacheWorkerSource = ' + json.dumps(worker) + ';\n'
                 + 'new Function("module", "exports", "define", ' + json.dumps((root.parent / 'vendor/flac-decoder-0.2.11/flac-decoder.min.js').read_text(encoding='utf-8')) + ').call(globalThis);\n'
                 + '\n'.join(path.read_text(encoding='utf-8') for path in sources))
startup_bundle = (root / 'startup.js').read_text(encoding='utf-8')
subprocess.run(['node', '--check', '-'], input=player_bundle.encode('utf-8'), check=True)
subprocess.run(['node', '--check', '-'], input=startup_bundle.encode('utf-8'), check=True)
with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.write(root / 'manifest.json', 'manifest.json')
    archive.writestr('startup_script.js', startup_bundle)
    archive.writestr('player.js', player_bundle)
    archive.write(root.parent / 'LICENSE', 'LICENSE')
    for license_file in [root.parent / 'vendor/flac-decoder-0.2.11/LICENSE', root.parent / 'vendor/flac-decoder-0.2.11/libFLAC-COPYING']:
        archive.write(license_file, 'vendor/flac-' + license_file.name)
    archive.write(vendor / 'LICENSE', 'vendor/crypto-js-LICENSE')
print(output)
