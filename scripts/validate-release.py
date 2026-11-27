#!/usr/bin/env python3
"""Measure real Linux release processes; optionally verify abandoned-session exit.
No camera feeds, browser peers, credentials, or metrics are fabricated.
"""
import argparse
import json
import os
from pathlib import Path
import socket
import statistics
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

parser = argparse.ArgumentParser()
parser.add_argument('--binary', default='dist/peerstream')
parser.add_argument('--output', default='docs/linux-measurements.json')
parser.add_argument('--verify-idle', action='store_true', help='wait up to 70s for a paired, abandoned session to stop')
args = parser.parse_args()
binary = str(Path(args.binary).resolve())
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def request(url, body=None):
    data = None if body is None else json.dumps(body).encode()
    headers = {'Content-Type': 'application/json', 'X-PeerStream': '1', 'Origin': url.split('/api/')[0]}
    with opener.open(urllib.request.Request(url, data=data, headers=headers), timeout=3) as response:
        return json.load(response)


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def proc_cpu(pid):
    fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf('SC_CLK_TCK')


with tempfile.TemporaryDirectory(prefix='peerstream-validation-') as directory:
    env = dict(os.environ, XDG_CONFIG_HOME=directory)
    samples = []
    for i in range(5):
        address = f'127.0.0.1:{free_port()}'
        url = 'http://' + address
        start = time.perf_counter()
        p = subprocess.Popen([binary, '-no-browser', '-listen', address], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            while True:
                if p.poll() is not None:
                    raise RuntimeError('backend exited during startup')
                try:
                    health = request(url + '/api/v1/health')
                    break
                except (OSError, urllib.error.URLError):
                    if time.perf_counter() - start > 3:
                        raise RuntimeError('backend readiness timed out')
                    time.sleep(.005)
            samples.append(round((time.perf_counter() - start) * 1000, 2))
            if i == 4:
                second = subprocess.run([binary, '-no-browser', '-listen', address], env=env, timeout=3)
                if second.returncode != 0 or p.poll() is not None:
                    raise RuntimeError('second launch did not reuse the running instance')
                request(url + '/api/v1/lease', {'sessionId': ''})
                cpu_start = proc_cpu(p.pid)
                idle_start = time.perf_counter()
                time.sleep(5)
                cpu_percent = 100 * (proc_cpu(p.pid) - cpu_start) / (time.perf_counter() - idle_start)
                status = Path(f'/proc/{p.pid}/status').read_text()
                rss_kib = int(next(line for line in status.splitlines() if line.startswith('VmRSS:')).split()[1])
                result = {'platform': 'Linux amd64', 'startupExternalMs': samples, 'startupMedianMs': round(statistics.median(samples), 2),
                          'backendReadyInternalMs': health['backendReadyMs'], 'idleCPUPercentOver5Seconds': round(cpu_percent, 2),
                          'idleRSSKiB': rss_kib, 'singleInstanceReuse': True, 'physicalMediaValidation': 'Pending'}
                if args.verify_idle:
                    started = request(url + '/api/v1/session/start', {'requestId': 'release-validation'})
                    # This is real HTTP pairing, without a browser or media tracks.
                    request('http://' + started['address'] + '/lan/v1/join', {'code': started['code'], 'name': 'Release validation'})
                    request(url + '/api/v1/lease', {'sessionId': started['sessionId']})
                    wait_start = time.perf_counter()
                    print('Paired signaling session abandoned; checking automatic shutdown…', flush=True)
                    p.wait(timeout=70)
                    result['abandonedSessionExitSeconds'] = round(time.perf_counter() - wait_start, 2)
                    if p.returncode != 0:
                        raise RuntimeError('abandoned-session shutdown failed')
        finally:
            if p.poll() is None:
                p.terminate()
                p.wait(timeout=5)
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    Path(args.output).write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result, indent=2))
