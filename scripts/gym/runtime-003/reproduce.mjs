import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../../../",import.meta.url));
const [destination, mode] = process.argv.slice(2);
if (!destination || mode && mode !== "--build-only") throw new Error("Supply a new output directory and optionally --build-only");
const output=resolve(destination);
mkdirSync(output);
const revisions = {base:"9f6c0356526372631293cc47359cd1e382563c7b",candidate:"c9b063c520c003af0e3d86edee9706589726d1e1"};
for (const [arm, ref] of Object.entries(revisions)) {
  const sha=execFileSync("git",["rev-parse","--verify",ref+"^{commit}"],{cwd:root,encoding:"utf8"}).trim();
  const src=join(output,arm+"-source"), archive=join(output,arm+".tar"), deps=join(src,"node_modules");
  mkdirSync(src);
  execFileSync("git",["archive","--format=tar","--output="+archive,sha],{cwd:root});
  execFileSync("tar",["xf",archive,"-C",src]);
  unlinkSync(archive);
  mkdirSync(deps);
  for (const dep of readdirSync(join(root,"node_modules"))) {
    if (dep !== "@sideagent" && dep !== "node_modules") symlinkSync(join(root,"node_modules",dep),join(deps,dep));
  }
  mkdirSync(join(deps,"@sideagent"));
  for (const name of ["agent","extension"]) symlinkSync("../../"+name,join(deps,"@sideagent",name));
  execFileSync(process.execPath,[join(src,"extension/build.mjs")],{cwd:src,stdio:"inherit",env:{...process.env,SIDEAGENT_BUILD_DIST:join(output,arm)}});
  writeFileSync(join(output,arm+"-revision.txt"),sha+"\n");
}
if (mode !== "--build-only") {
  const matrix=join(output,"paired");
  execFileSync(process.execPath,[join(root,"scripts/gym/runtime-003/matrix.mjs"),join(output,"base"),join(output,"candidate"),matrix],{cwd:root,stdio:"inherit"});
  execFileSync(process.execPath,["--import","tsx",join(root,"scripts/gym/runtime-003/summary.mts"),matrix,join(output,"analysis")],{cwd:root,stdio:"inherit"});
}
