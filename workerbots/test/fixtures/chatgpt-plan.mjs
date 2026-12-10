// Replace only the external issuer and inference service in the CLI child.
import { Harness } from "@openworkerai/harness-sdk";
const request = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const dest = new URL(url instanceof Request ? url.url : url);
  if (["auth.openai.com","api.openai.com"].includes(dest.hostname))
    return request(process.env.PLAN_TEST_ORIGIN + dest.pathname, init);
  return request(url, init);
};
const register = Harness.prototype.setModelProvider;
Harness.prototype.setModelProvider = function (provider) {
  if (provider.api === "chatgpt-plan")
    provider = {...provider,baseUrl:process.env.PLAN_TEST_ORIGIN + "/v1"};
  return register.call(this,provider);
};
