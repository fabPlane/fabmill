/** Experiment only: same pipeline calls and user-visible fields as current production
 * runPcbPipeline, swapping only checkClearances via generatePcbJob(dfm:false).
 * The production entry, API, UI and driver remain unchanged. */
import { generatePcbJob, type PcbCamOptionsInput } from '../../packages/cam/src';
import { getPreset, placeBoardOnStock, runGcode, type StockPlacement } from '../../packages/simulator/src';
import type { PcbPipelineInput, PcbPipelineResult, PcbPipelineSummary } from '../../packages/pipeline/src/pcb';
import { nativeClearance } from './codec';
export function runHybrid(input:PcbPipelineInput,binary:string):PcbPipelineResult {
  const presetId=input.preset??'fabmill-v1'; const base=getPreset(presetId);const name=input.name??'pcb';let placement:StockPlacement|null=null;
  const options:PcbCamOptionsInput={name,dialect:presetId.startsWith('carvera')?'carvera':'grbl',...(base.atc.enabled?{atcSlots:base.atc.slots.length}:{}),...(input.cam??{})};
  const t0=performance.now();
  const cam=generatePcbJob({copper:input.copper,...(input.edge!==undefined?{edge:input.edge}:{}),...(input.drills?.length?{drills:input.drills}:{}),options,dfm:false,placeWorkOrigin:board=>{
    placement=placeBoardOnStock(base,board,{...(input.stockMargin!==undefined?{margin:input.stockMargin}:{})});return placement.workOrigin;
  }});
  cam.dfm=nativeClearance(binary,cam.copper,{toolDiameter:cam.options.isolation.toolDiameter,...(cam.board.outline.length?{board:cam.board.outline}:{})});
  if(cam.dfm.violations>0)cam.warnings.push(`dfm: ${cam.dfm.violations} copper gap(s) narrower than the ⌀${cam.options.isolation.toolDiameter} mm isolation tool (min ${cam.dfm.minClearance?.toFixed(3)} mm) will not be isolated`);
  const camMs=performance.now()-t0;
  const placed:StockPlacement=placement??placeBoardOnStock(base,{width:cam.board.width,height:cam.board.height});const preset=placed.preset;const b=cam.board;const iso=cam.options.isolation;
  const sim=runGcode(cam.gcode,{preset,...(input.source?{source:input.source}:{}),svg:{title:input.title??`${name} — simulated on ${preset.name.split(' (')[0]}`,subtitle:`${b.width.toFixed(1)} × ${b.height.toFixed(1)} mm board · ${cam.stats.isolationPaths} isolation paths (⌀${iso.toolDiameter} mm, ${iso.passes} passes, ${iso.depth} mm deep) · ${cam.stats.drillHits} drill hits · ${cam.stats.slots} slots · cutout with ${cam.options.outline.tabs?.count??0} tabs · ${cam.stats.autolevel.nx?`${cam.stats.autolevel.nx}×${cam.stats.autolevel.ny} autolevel grid`:'no autolevel'}`,copper:cam.copper,outline:b.outline}});
  const r=(cam.options.outline.toolDiameter??1)/2;const cb=sim.summary.bounds.cutsWork;const inside=!!cb&&cb.minX>=-r-.01&&cb.minY>=-r-.01&&cb.maxX<=b.width+r+.01&&cb.maxY<=b.height+r+.01;
  const summary:PcbPipelineSummary={board:{name,widthMm:b.width,heightMm:b.height,boundsWork:b.bounds,sourceOffset:b.sourceOffset},placement:{workOrigin:placed.workOrigin,stock:{origin:{...placed.stock.origin},width:placed.stock.width,height:placed.stock.height,warpMm:placed.stock.warp},resized:placed.resized,fits:placed.fits,notes:placed.notes},cam:{...cam.stats,warnings:cam.warnings,gcodeLines:cam.gcode.length,runtimeMs:Math.round(camMs)},toolPlan:cam.toolPlan,dfm:cam.dfm,checks:{cutsInsideBoardPlusToolRadius:inside},simulation:sim.summary};
  return {name,preset,placement:placed,cam,sim,camMs,checks:{cutsInsideBoardPlusToolRadius:inside,outlineToolRadius:r},summary};
}
