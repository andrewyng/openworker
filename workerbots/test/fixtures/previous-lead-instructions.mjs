// Simulate a Board saved by a build with a different Lead prompt.
import { Harness } from "@openworkerai/harness-sdk";
const createAgent = Harness.prototype.createAgent;
Harness.prototype.createAgent = function (definition) {
  return createAgent.call(this, { ...definition, instructions: "Previous beta Lead instructions." });
};
