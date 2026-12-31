import assert from 'node:assert/strict';
import {runGcode} from '../../packages/simulator/src/run';
import {runFastGcode} from './fast-sim';
import {decodeNative, verifyDecoded} from './codec';
const binary=process.argv[2]!;
const cases=[
 ['G0 X10','G1 X1'], ['G1 X10'],
 ['G20','G90','G0 X1 Y2','G91','G0 X1','G1 Y-.5 F10','G21','G90','G0 X0.5 Y+2.0'],
 ['G10 L2 P1 X10 Y20 Z-30','G54','G0 X1 Y1 Z1','G10 L2 P2 X100 Y100 Z-10','G55','G0 X0 Y0 Z0','G53 G0 X5 Y5 Z-1'],
 ['G0 X40 Y30','G92 X5','G0 X0','G92.1'],
 ['G0 X350','G0 X10','$X','G0 X10'],
 ['G0 X50 Y50 Z-10','G17 G2 X60 Y50 I5 J0 F600','G3 X50 Y50 R5','G2 X50 Y50 I5 J0 Z-12','G1 X30 F200'],
 ['G0 X50 Y50','G2 X70 Y50 I1 J0 F100','G87','M123','Q','G1 X10'],
 ['M112','G0 X5','M999','G0 X5'],
 ['(TOOL T7 D0.45 DRILL tiny drill)','G0 X1 ; comment','( only a comment )','G0 X2','M0','G0 X3'],
 ['G0 X0','G0 X-0','G0 X0.','G0 X.0','G1 X2 F123.4','G1 X3','G1 F200','X4'],
 ['G1 X10 X11 F200','G0  X2','G0 X3 ','g0 x4','G0X5','G0 X1e2','G0 X11','G1 X20 F0'],
 ['','G0 X1',' ','G0 X2','%','G0 X3'],
 ['G0 X100 Y100 Z-20','M112','$H','G0 X50 Y50 Z-20','G28'],
 ['G0 X1','G1 X2 F100','G1 X2','G1 X3','G0 X4','G0 X4'],
];
for(const [index,lines] of cases.entries()){
  verifyDecoded(lines,decodeNative(lines,binary));
  const base=runGcode(lines);
  for(const mode of ['fast-ts','fast-blood'] as const){
    const alt=runFastGcode(lines,{},mode,binary);
    assert.deepEqual(alt.summary,base.summary,`summary mismatch ${index} ${mode}`);
    assert.deepEqual(alt.machine.recorder.segments,base.machine.recorder.segments,`segments mismatch ${index} ${mode}`);
    assert.equal(alt.svg,base.svg,`SVG mismatch ${index} ${mode}`);
  }
}
const decoderOnly=['G0 X10000000','G0 X10000001','G1 X-0 F1','G0 X.12345678901234','G0 X+1.','G0 X000.2','G0 X2Y3','G0 X1\tY2','G0 X01.02','G0 X−1','G0 XNaN','G0 X1e99'];
verifyDecoded(decoderOnly,decodeNative(decoderOnly,binary));
const generated=Array.from({length:10_000},(_,n)=>"G1 X"+((n*9301+49297)%233280/233280*10000).toPrecision(16)+" F"+(n/37));
assert.equal(verifyDecoded(generated,decodeNative(generated,binary)),generated.length);
for(const raw of [Buffer.from("FSIM"),Buffer.from("bogus"),Buffer.from("FSIM00000000000000000000")]){const p=Bun.spawnSync({cmd:[binary],stdin:raw,stdout:"pipe",stderr:"pipe"});assert.notEqual(p.exitCode,0);assert.equal(p.stdout.length,0);}
console.log(`${cases.length} offline programs, ${cases.flat().length+decoderOnly.length} parser lines plus 10,000 generated numeric lines and 3 malformed frames, exact summary/segments/SVG on both modes`);
