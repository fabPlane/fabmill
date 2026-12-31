#!/usr/bin/env python3
"""Offline simulator experimental fast path only; reuses exact process-tree meter."""
import argparse, hashlib, json, os, sys, subprocess
from pathlib import Path
HERE=Path(__file__).resolve().parent
sys.dont_write_bytecode=True
sys.path.insert(0,str(HERE.parent/'blood-cam'))
from bench import run, summary, fixture_paths, ROOT

def main():
    p=argparse.ArgumentParser();p.add_argument('--native',type=Path,required=True);p.add_argument('--corpus',type=Path);p.add_argument('--output',type=Path,required=True);p.add_argument('--trials',type=int,default=7);a=p.parse_args()
    result={'trials':a.trials,'native_binary_bytes':a.native.stat().st_size,'fixtures':{}}
    for name,paths in fixture_paths(a.corpus):
        modes=('bun','fast-ts','fast-blood');checks=None;records={k:[] for k in modes};times={k:[] for k in modes}
        cmds={k:['bun',HERE/'full-job.ts',k,a.native.resolve(),name,*paths[:2],'1',*paths[2:]] for k in modes}
        gate=json.loads(subprocess.check_output(list(map(str,cmds['bun'])),cwd=ROOT,env=dict(os.environ,VERIFY_DECODE='1')))
        for cmd in list(cmds.values())[1:]:subprocess.run(list(map(str,cmd)),stdout=subprocess.DEVNULL,cwd=ROOT,check=True)
        for trial in range(a.trials):
            for k in modes[trial%3:]+modes[:trial%3]:
                data,r=run(cmds[k]);
                if checks is None:checks=gate['check']
                assert data['check']==checks,f'{name} full job mismatch {k}'
                records[k].append(r);times[k].append(data['times'][0])
        result['fixtures'][name]={'files':[{'name':p.name,'sha256':hashlib.sha256(p.read_bytes()).hexdigest()} for p in paths],'checks':checks,'verified_eligible':gate['verifiedEligible'],'summary':summary(records),'trials':records,'job_timings':times}
        print(name,json.dumps(result['fixtures'][name]['summary']),flush=True)
        a.output.write_text(json.dumps(result,indent=2)+'\n')
if __name__=='__main__':main()
