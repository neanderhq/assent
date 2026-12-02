import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";

export const screens = [
  {width:1440,height:900}, {width:820,height:900}, {width:375,height:812}, {width:1280,height:600}, {width:375,height:600},
];
const records=[];
export const reviewing=process.env.ASSENT_UI_REVIEW==="1";

export async function inspectUI(page,label,role) {
  if(!reviewing)return;
  await mkdir("test-results/ui",{recursive:true});
  const original=page.viewportSize();
  for(const size of screens) {
    await page.setViewportSize(size);
    await page.evaluate(async()=>{
      await document.fonts.ready;
      const transitions=document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().endTime<Infinity);
      await Promise.allSettled(transitions.map(animation=>animation.finished));
    });
    const name=label+"-"+size.width+"x"+size.height;
    const screenshot="test-results/ui/"+name+".png";
    const metrics=await page.evaluate(()=>{
      const rect=(el)=>el?.getBoundingClientRect();
      const main=rect(document.querySelector("main"));
      return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth, mainWidth:main?.width, font:getComputedStyle(document.body).fontFamily,
        layout:{visibleMain:!!main && main.width>0},theme:document.documentElement.classList.contains("dark")?"dark":"light"};
    });
    const record={label,role,size,route:new URL(page.url()).pathname,metrics,screenshot};
    if(size.height===900 && size.width===1440 || size.height===812 && size.width===375) {
      const scan=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze();
      record.axe={
        issues:scan.violations.map(issue=>({id:issue.id,impact:issue.impact,nodes:issue.nodes.map(node=>({target:node.target,summary:node.failureSummary}))})),
        incomplete:scan.incomplete.map(item=>({id:item.id, nodes:item.nodes.map(node=>node.target)})),
      };
    }
    records.push(record);
    await page.screenshot({path:screenshot,animations:"disabled"});
  }
  if(original) await page.setViewportSize(original);
}

export async function finishUI() {
  if(!reviewing)return;
  await writeFile("test-results/ui/layout-and-axe.json",JSON.stringify(records,null,2));
  const failures=records.flatMap(row=>[
    ...(row.metrics.scrollWidth>row.metrics.width ? [{screen:row.label,size:row.size,kind:"page overflow"}] : []),
    ...(row.axe?.issues.map(issue=>({screen:row.label,size:row.size,...issue})) ?? []),
  ]);
  assert.deepEqual(failures,[]);
}
