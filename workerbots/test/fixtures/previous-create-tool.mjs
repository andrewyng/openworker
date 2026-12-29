// Start the first CLI process with the descriptor from a simulated older build.
import { Harness } from "@openworkerai/harness-sdk";
const register = Harness.prototype.registerTools;
Harness.prototype.registerTools = function (group) {
  if (group.namespace === "work" && group.tools.create) {
    const create = group.tools.create;
    group = {...group, tools:{...group.tools, create:{
      ...create, inputSchema:{...create.inputSchema, properties:{
        ...create.inputSchema.properties, legacyLabel:{type:"string"},
      }},
    }}};
  }
  return register.call(this, group);
};
