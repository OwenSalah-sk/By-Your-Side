import assert from "node:assert/strict";
import { test } from "node:test";
import { ProgramReadQueue } from "../../../agent/src/program-read-queue.ts";

test("arbitrary tab reads retain all preceding conflicting operations", async () => {
  let seed = 736103;
  const next = (mod: number) => {
    seed = (Math.imul(seed,1664525)+1013904223) >>> 0;
    return Math.floor(seed/4294967296*mod);
  };
  for (let trial=0;trial<2048;trial++) {
    const parallel = (trial % 8) !== 0;
    const queue = new ProgramReadQueue(parallel);
    const finished = new Set<number>();
    const resources: Array<number|null> = [];
    let overlapping = 0;
    const length = 4+next(21);
    for (let i=0;i<length;i++) {
      const tabId = 1+next(8);
      const kind = next(7);
      const op = ["snapshot","read_element","read_elements","fill","snapshot","snapshot","read_element"][kind]!;
      const params = [{tabId},{tabId,target:"main"},{tabId,selector:"p"},{tabId,target:"input",value:"draft"},{},{tabId,decision:true},{tabId,target:"input",readback:{}}][kind]!;
      const resource = kind<3 && parallel ? tabId : null;
      resources.push(resource);
      const delay = next(9);
      const lane = queue.lane(op,params);
      lane.tail = lane.tail.then(async () => {
        for (let j=0;j<i;j++) {
          if (resource===null || resources[j]===null || resources[j]===resource) {
            assert.ok(finished.has(j),`seed=736103 trial=${trial} job=${i} predecessor=${j}`);
          }
        }
        assert.ok(++overlapping <= 4);
        for (let tick=0;tick<delay;tick++) await Promise.resolve();
        finished.add(i);
        overlapping--;
      });
    }
    await queue.drained();
    assert.equal(finished.size,length);
  }
});
