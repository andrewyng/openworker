import { readFileSync } from "node:fs";
import { defaults, modes, validProfile, type Templates } from "./procedures.js";
import { UsageError } from "./config.js";

export function loadTemplates(path:string): Templates {
  try {
    const data=JSON.parse(readFileSync(path,"utf8")) as Templates;
    if (Number.isSafeInteger(data.revision) && data.revision>=0 && Number.isInteger(data.defaultMode) &&
      data.defaultMode>=0 && data.defaultMode<modes.length && Array.isArray(data.profiles) &&
      data.profiles.length===modes.length && data.profiles.every((v,i)=>validProfile(v)&&v.mode===i)) return data;
  } catch(error) {
    if ((error as NodeJS.ErrnoException).code==="ENOENT") return defaults();
  }
  throw new UsageError("Cannot read the workspace operating procedures.");
}
