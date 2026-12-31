#!/usr/bin/env python3
"""Benchmark only non-hardware DFM and the full simulated PCB job. macOS arm64."""
import argparse,ctypes,hashlib,json,os,re,statistics,struct,subprocess,tempfile,time
from pathlib import Path
HERE=Path(__file__).resolve().parent;ROOT=HERE.parent.parent
LIB=ctypes.CDLL('/usr/lib/libproc.dylib')
LIB.proc_pidinfo.argtypes=[ctypes.c_int,ctypes.c_int,ctypes.c_uint64,ctypes.c_void_p,ctypes.c_int]
LIB.proc_listchildpids.argtypes=[ctypes.c_int,ctypes.c_void_p,ctypes.c_int]

def children(pid):
    # 128-entry bound is well above this offline pipeline's one child worker.
    data=(ctypes.c_int*128)();n=LIB.proc_listchildpids(pid,data,ctypes.sizeof(data))
    if n>128:raise RuntimeError('unexpected process tree size')
    return [p for p in data[:max(0,n)] if p>0]

def rss(pid):
    data=(ctypes.c_uint64*12)()
    n=LIB.proc_pidinfo(pid,4,0,data,ctypes.sizeof(data)) # PROC_PIDTASKINFO; resident_size is second u64
    return int(data[1]) if n>=16 else 0

def tree(pid):
    seen=set();q=[pid];items=[]
    while q:
        x=q.pop()
        if x in seen:continue
        seen.add(x);items.append((x,rss(x)));q.extend(children(x))
    return items

def run(command,stdin=None):
    with tempfile.TemporaryFile() as out,tempfile.TemporaryFile() as err,tempfile.TemporaryFile() as fin:
        if stdin is not None:fin.write(stdin);fin.seek(0)
        started=time.perf_counter();p=subprocess.Popen(['/usr/bin/time','-l',*map(str,command)],stdin=fin,stdout=out,stderr=err,cwd=ROOT)
        peak=0;child_peak=0;observed=0;samples=0
        while p.poll() is None:
            # Sample the timed command and any native worker, excluding /usr/bin/time wrapper.
            for pid in children(p.pid):
                items=tree(pid)
                peak=max(peak,sum(r for _,r in items));child_peak=max(child_peak,sum(r for x,r in items if x!=pid));observed=max(observed,len(items))
            samples+=1;time.sleep(.001)
        wall=time.perf_counter()-started
        out.seek(0);err.seek(0);std=out.read();serr=err.read().decode()
        if p.returncode:raise RuntimeError(f'exit {p.returncode}: {serr[:500]}')
    m=re.search(r'([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys',serr);r=re.search(r'(\d+)\s+maximum resident set size',serr)
    if not m or not r:raise RuntimeError('missing time -l data')
    return json.loads(std),{'wall_s':wall,'cpu_s':float(m[2])+float(m[3]),'time_reported_rss_bytes':int(r[1]),'sampled_tree_rss_bytes':peak,'sampled_descendant_rss_bytes':child_peak,'max_processes_observed':observed,'samples':samples}

def summary(records):
    return {k:{m:{'median':statistics.median(x[m] for x in rs),'min':min(x[m] for x in rs),'max':max(x[m] for x in rs)} for m in ('wall_s','cpu_s','time_reported_rss_bytes','sampled_tree_rss_bytes','sampled_descendant_rss_bytes','max_processes_observed')} for k,rs in records.items()}

def fixture_paths(corpus):
    a=ROOT/'examples/a13-2l';yield 'A13',[a/'REVH_MAIN_A13_2L-F_Cu.gtl',a/'REVH_MAIN_A13_2L-Edge_Cuts.gm1',a/'REVH_MAIN_A13_2L.drl']
    if corpus:
        for name in ('B02','B16'):
            p=corpus/name/'artwork';yield name,[p/'input-F_Cu.gbr',p/'input-Edge_Cuts.gbr',*sorted(p.glob('*.drl'))]

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--native',type=Path,required=True);parser.add_argument('--reference',type=Path,required=True);parser.add_argument('--corpus',type=Path);parser.add_argument('--trials',type=int,default=7);parser.add_argument('--kernel-reps',type=int,default=30);parser.add_argument('--job-reps',type=int,default=1);parser.add_argument('--output',type=Path,required=True);args=parser.parse_args()
    native=args.native.resolve();reference=args.reference.resolve();assert args.trials>=1 and args.kernel_reps>=1 and args.job_reps>=1
    result={'kernel_reps':args.kernel_reps,'job_reps':args.job_reps,'trials':args.trials,'binary_bytes':{'bun':reference.stat().st_size,'blood':native.stat().st_size},'fixtures':{}}
    with tempfile.TemporaryDirectory() as td:
        td=Path(td)
        for name,paths in fixture_paths(args.corpus):
            if not all(p.exists() for p in paths):raise FileNotFoundError(f'{name} missing fixture')
            # Build the exact same fixture from the public board on unchanged CAM; parity gate first.
            env=dict(os.environ,FAB_SAVE=str(td));subprocess.run(['bun',str(HERE/'parity.ts'),str(native),name,*map(str,paths)],cwd=ROOT,env=env,check=True)
            frame=bytearray((td/f'{name}.fcam').read_bytes());struct.pack_into('<I',frame,12,args.kernel_reps)
            expected=json.load(open(td/f'{name}-baseline.json'));records={'bun':[],'blood':[]};commands={'bun':[reference],'blood':[native]}
            # One untimed warm-up to avoid OS code signature verification bias.
            for cmd in commands.values():subprocess.run(list(map(str,cmd)),input=frame,stdout=subprocess.DEVNULL,cwd=ROOT,check=True)
            for trial in range(args.trials):
                seq=list(commands) if trial%2==0 else list(reversed(commands))
                for key in seq:
                    data,r=run(commands[key],frame)
                    assert data==expected,f'{name} kernel parity {key}';records[key].append(r)
            jobs={'bun':[],'hybrid':[]};checks=None;durations={k:[] for k in jobs}
            cmds={key:['bun',HERE/'full-job.ts',key,native,name,*paths[:2],str(args.job_reps),*paths[2:]] for key in jobs}
            for cmd in cmds.values():subprocess.run(list(map(str,cmd)),stdout=subprocess.DEVNULL,cwd=ROOT,check=True)
            for trial in range(args.trials):
                seq=list(cmds) if trial%2==0 else list(reversed(cmds))
                for key in seq:
                    data,r=run(cmds[key]);
                    if checks is None:checks=data['check']
                    assert data['check']==checks,f'{name} full job output mismatch: {key}';jobs[key].append(r);durations[key].append(data['times'])
            result['fixtures'][name]={'files':[{'name':p.name,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'bytes':p.stat().st_size} for p in paths], 'frame_bytes':len(frame),'checks':checks,'kernel':{'summary':summary(records),'trials':records},'full_job':{'summary':summary(jobs),'trials':jobs,'job_timings':durations}}
            print(name,'kernel',json.dumps(result['fixtures'][name]['kernel']['summary']),'full job',json.dumps(result['fixtures'][name]['full_job']['summary']),flush=True)
    args.output.write_text(json.dumps(result,indent=2)+'\n');print('wrote',args.output,flush=True)
if __name__=='__main__':main()
