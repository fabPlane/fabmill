// Baseline imports the real unchanged TS functions (not a reimplementation).
import { parseGcodeLine, analyzeProgram } from "../../packages/core/src/gcode";
import { crc16Xmodem, crc32IsoHdlc } from "../../packages/core/src/crc";
import { readFileSync } from "node:fs";
const mode = process.env.FAB_MODE ?? "parse";
const reps = Number(process.env.FAB_REPS ?? "1");
const input = readFileSync(process.env.FAB_INPUT ?? "input.gcode", "utf8");
if (/[^\x00-\x7f]/.test(input)) process.exit(3);
const lines = input.split(/\r?\n/); if (lines.at(-1) === "") lines.pop();
if (mode === "analyze") {
  let total = 0; let last = analyzeProgram(lines);
  for(let rep=0;rep<reps;rep++){last=analyzeProgram(lines);total+=last.moves;}
  console.log(`moves=${total}`);
  for(const [a,axis] of (["x","y","z"] as const).entries()){
    const m=last.machine[axis],w=last.work[axis];
    if(m)console.log(`machine ${a} ${m.min} ${m.max}`);
    if(w)console.log(`work ${a} ${w.min} ${w.max}`);
  }
  for(const a of last.unknownAxes)console.log(`unknown ${a.toUpperCase().charCodeAt(0)}`);
  process.exit(0);
}
const preencoded=mode==="crc-bytes"?lines.map(line=>new TextEncoder().encode(line)):null;
let n=0,w=0,c=0,s=0,sum=0,cs16=0,cs32=0;
const bits = new DataView(new ArrayBuffer(8));
for(let rep=0;rep<reps;rep++) for(const line of lines){
  n++;
  if(mode!=="crc" && mode!=="crc-bytes"){
    const p=parseGcodeLine(line);
    w+=p.words.length;c+=p.comments.length;if(p.system!==undefined)s++;
    for(const word of p.words)sum+=word.value;
    if(mode==="verify"){
      let out=`L ${p.words.length} ${p.comments.length}\n`;
      for(const word of p.words){bits.setFloat64(0,word.value);out+=`W ${word.letter.charCodeAt(0)} ${Buffer.byteLength(word.text)} ${word.text} ${bits.getBigUint64(0)}\n`;}
      for(const comment of p.comments)out+=`C ${Buffer.byteLength(comment)} ${comment}\n`;
      if(p.system!==undefined)out+=`S ${Buffer.byteLength(p.system)} ${p.system}\n`;
      process.stdout.write(out);
    }
  }
  if(mode!=="parse"){
    const data=preencoded?.[(n-1)%lines.length]??line;
    const x=crc16Xmodem(data),y=crc32IsoHdlc(data);cs16+=x;cs32+=y;
    if(mode==="verify")process.stdout.write(`R ${x} ${y}\n`);
  }
}
console.log(`n=${n} w=${w} c=${c} s=${s} sum=${sum} crc16=${cs16} crc32=${cs32}`);
