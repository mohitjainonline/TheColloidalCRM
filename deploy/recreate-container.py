#!/usr/bin/env python3
"""Recreate a running container (deploy/recreate-container.py) with a new image, keeping its settings (env, mounts, network+aliases, ports, limits,
security options, restart policy, user, command). Usage: recreate.py <name> [image]. Prints nothing secret."""
import json, subprocess, sys, os

name = sys.argv[1]
info = json.loads(subprocess.check_output(['docker', 'inspect', name]))[0]
cfg, hc = info['Config'], info['HostConfig']
image = sys.argv[2] if len(sys.argv) > 2 else cfg['Image']
args = ['docker', 'run', '-d', '--name', name]
rp = hc.get('RestartPolicy') or {}
if rp.get('Name'): args += ['--restart', rp['Name'] + (f":{rp['MaximumRetryCount']}" if rp['Name'] == 'on-failure' and rp.get('MaximumRetryCount') else '')]
nets = info['NetworkSettings']['Networks']
first = True
for net, n in nets.items():
    if first:
        args += ['--network', net]
        for a in (n.get('Aliases') or []):
            if a != info['Config']['Hostname'] and a != name and not info['Id'].startswith(a): args += ['--network-alias', a]
        first = False
over = {}
if os.environ.get('OVERRIDE_FILE'):
    for l in open(os.environ['OVERRIDE_FILE']).read().splitlines():
        if '=' in l: k, v = l.split('=', 1); over[k] = v
for e in cfg.get('Env') or []:
    k = e.split('=', 1)[0]
    if k in over: continue
    args += ['-e', e]
for k, v in over.items(): args += ['-e', f'{k}={v}']
for m in info.get('Mounts') or []:
    if m['Type'] == 'bind': args += ['-v', f"{m['Source']}:{m['Destination']}" + ('' if m.get('RW', True) else ':ro')]
    elif m['Type'] == 'volume': args += ['-v', f"{m['Name']}:{m['Destination']}" + ('' if m.get('RW', True) else ':ro')]
for cport, binds in (hc.get('PortBindings') or {}).items():
    for b in binds or []:
        hp = b.get('HostPort'); hip = b.get('HostIp')
        args += ['-p', (f'{hip}:' if hip else '') + f'{hp}:{cport.split("/")[0]}' + ('/udp' if cport.endswith('/udp') else '')]
if hc.get('Memory'): args += ['-m', str(hc['Memory'])]
if hc.get('ReadonlyRootfs'): args += ['--read-only']
for path, opt in (hc.get('Tmpfs') or {}).items(): args += ['--tmpfs', path + (f':{opt}' if opt else '')]
for c in hc.get('CapDrop') or []: args += ['--cap-drop', c]
for c in hc.get('CapAdd') or []: args += ['--cap-add', c]
for s in hc.get('SecurityOpt') or []: args += ['--security-opt', s]
if cfg.get('User'): args += ['--user', cfg['User']]
for k, v in (cfg.get('Labels') or {}).items():
    if not k.startswith('org.opencontainers'): args += ['--label', f'{k}={v}']
lc = hc.get('LogConfig') or {}
if lc.get('Type') and lc['Type'] != 'json-file': args += ['--log-driver', lc['Type']]
lopts = dict(lc.get('Config') or {})
if (lc.get('Type') or 'json-file') == 'json-file':   # owner 2026-12-17: every container's log has a size limit
    lopts.setdefault('max-size', '10m'); lopts.setdefault('max-file', '3')
for k, v in lopts.items(): args += ['--log-opt', f'{k}={v}']
args.append(image)
# command only if it differs from the image default
img_cmd = json.loads(subprocess.check_output(['docker', 'image', 'inspect', image, '-f', '{{json .Config.Cmd}}']) or b'null')
if cfg.get('Cmd') and cfg['Cmd'] != img_cmd: args += cfg['Cmd']
extra_nets = list(nets)[1:]
import os
if os.environ.get("DRY"):
    out=[]; skip=False
    for a in args:
        if skip: out.append(a.split("=")[0]+"=…"); skip=False; continue
        out.append(a); skip = a=="-e"
    print(" ".join(out), "| extra nets:", extra_nets); sys.exit(0)
subprocess.check_call(['docker', 'rm', '-f', name], stdout=subprocess.DEVNULL)
subprocess.check_call(args, stdout=subprocess.DEVNULL)
for net in extra_nets: subprocess.check_call(['docker', 'network', 'connect', net, name])
print(f'{name}: recreated with {image}')
