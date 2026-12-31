#!/usr/bin/env python3
"""Run only offline, ASCII G-code core parity/benchmarks on macOS (time -l RSS bytes)."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import random
import re
import statistics
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent

def run(exe, inp, mode, reps=1, timed=False):
    env = dict(os.environ, FAB_INPUT=str(inp), FAB_MODE=mode, FAB_REPS=str(reps))
    command = [str(exe)]
    if timed:
        command.insert(0, '-l'); command.insert(0, '/usr/bin/time')
    start = time.perf_counter()
    proc = subprocess.run(command, env=env, text=True, capture_output=True, check=True)
    elapsed = time.perf_counter() - start
    if not timed: return proc.stdout
    m = re.search(r'([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys', proc.stderr)
    rss = re.search(r'(\d+)\s+maximum resident set size', proc.stderr)
    if not m or not rss: raise AssertionError(f'cannot read time -l: {proc.stderr}')
    return proc.stdout, {'wall_s':elapsed, 'cpu_s':float(m[2])+float(m[3]), 'rss_bytes':int(rss[1])}

def totals(out):
    return dict((k,float(v) if k=='sum' else int(v)) for k,v in (p.split('=') for p in out.strip().split()))

def analyzer_output(out):
    lines = out.strip().splitlines()
    return int(lines[0].split('=')[1]), [(s[0],int(s[1]), *[float(n) for n in s[2:]]) for row in lines[1:] if (s := row.split())]

def equal(out1,out2,mode):
    if mode == 'verify':
        a=out1.splitlines(); b=out2.splitlines()
        assert a[:-1] == b[:-1], 'full word/comment/system/CRC records differ'
        assert totals(a[-1]) == totals(b[-1]), 'record totals differ'
    elif mode=='analyze':
        n, a=analyzer_output(out1); m,b=analyzer_output(out2)
        assert n==m and len(a)==len(b), 'analyzer shape differs'
        for x,y in zip(a,b):
            assert x[:2]==y[:2] and len(x)==len(y), (x,y)
            assert all(math.isclose(p,q,rel_tol=1e-12,abs_tol=1e-10) for p,q in zip(x[2:],y[2:])),(x,y)
    else:
        assert totals(out1)==totals(out2), (out1,out2)

def random_fixture(seed, dest):
    r = random.Random(seed)
    cmds=['G0','G1','G2','G3','G53 G0','G10 L2 P1','G10 L20 P1','G92','G91','G90','G20','G21','G28','G30','M6 T1','G38.2','G32','$H','G94','G54']
    lines=['G21 G90','G0 X0 Y0 Z0']
    for _ in range(100):
        cmd=r.choice(cmds)
        axes=' '.join(f'{k}{r.randrange(-1000,1000)/100:g}' for k in 'XYZ' if r.random()<.7)
        if cmd in ('G2','G3'): axes+=' '+f'I{r.randrange(-100,100)/100:g} J{r.randrange(-100,100)/100:g}'
        lines.append(f'{cmd} {axes} (seed {seed}) ; fuzz')
    dest.write_text('\n'.join(lines)+'\n')


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--bun', type=Path, required=True, help='compiled baseline executable')
    parser.add_argument('--blood', type=Path, required=True)
    parser.add_argument('--input', type=Path, default=ROOT/'traces/a13/job.gcode')
    parser.add_argument('--reps', type=int, default=500)
    parser.add_argument('--trials', type=int, default=7)
    parser.add_argument('--output', type=Path, default=HERE/'results.json')
    args=parser.parse_args()
    exes={'bun':args.bun.resolve(),'blood':args.blood.resolve()}
    paths=[args.input.resolve(),ROOT/'examples/sample-pcb-job.gcode',HERE/'edge.gcode',HERE/'analyze-edge.gcode']
    parity=[]
    for p in paths:
        for mode in ('verify','analyze'):
            a,b=[run(exe,p,mode) for exe in exes.values()]; equal(a,b,mode)
        parity.append({'input':str(p.relative_to(ROOT)) if p.is_relative_to(ROOT) else p.name,'lines':len(p.read_bytes().splitlines()),'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'verified':['exact per-token words, f64 bits, comments, system, CRC16/CRC32','static analyzer numeric bounds and unknown axes']})
    with tempfile.TemporaryDirectory() as td:
        for seed in range(30):
            p=Path(td)/'random.gcode';random_fixture(seed,p)
            for mode in ('verify','analyze'):
                a,b=[run(exe,p,mode) for exe in exes.values()]; equal(a,b,mode)
    print(f'Parity: {len(parity)} fixtures + 30 deterministic generated programs; pass',flush=True)
    results={'input':parity[0], 'parity_fixtures':parity, 'random_programs':30, 'random_lines':3060, 'reps':args.reps, 'trials':args.trials, 'binary_bytes':{key:exe.stat().st_size for key,exe in exes.items()}, 'modes':{}}
    for mode in ('analyze','parse','crc','crc-bytes'):
        records={key:[] for key in exes}; expected=None
        # Each executable gets one untimed warm-up; every measurement starts a fresh process.
        for exe in exes.values():
            run(exe,args.input,mode,1)
        for trial in range(args.trials):
            seq=list(exes) if trial%2==0 else list(reversed(exes))
            for key in seq:
                out,m=run(exes[key],args.input,mode,args.reps,timed=True)
                if expected is None: expected=out
                equal(expected,out,mode)
                records[key].append(m)
        summary={key:{metric:{'median':statistics.median(t[metric] for t in r),'min':min(t[metric] for t in r),'max':max(t[metric] for t in r)} for metric in ('wall_s','cpu_s','rss_bytes')} for key,r in records.items()}
        results['modes'][mode]={'summary':summary,'trials':records,'verified_output':expected}
        print(mode,json.dumps(summary),flush=True)
    args.output.write_text(json.dumps(results,indent=2)+'\n')
    print('wrote',args.output,flush=True)

if __name__=='__main__': main()
