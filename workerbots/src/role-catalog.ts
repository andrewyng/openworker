export type RoleCard = { label:string; category:string; summary:string; tags:string[] };

export const roleCatalog:Record<string,RoleCard>=Object.fromEntries([
  ["implementer","Implementer","Engineering","Build and test a scoped change in the assigned checkout.","Coding"],
  ["frontend","Frontend engineer","Engineering","Build responsive interfaces and check their browser behavior.","Coding,Design"],
  ["backend","Backend engineer","Engineering","Implement service logic and verify API behavior.","Coding"],
  ["api-designer","API designer","Engineering","Design request, response and error contracts for callers.","Coding,Design"],
  ["data-engineer","Data engineer","Engineering","Implement data transformations and check data quality.","Coding"],
  ["platform-engineer","Platform engineer","Engineering","Improve build, deployment and runtime configuration.","Coding"],
  ["release-engineer","Release engineer","Engineering","Prepare candidate artifacts and verify clean installations.","Coding,QA"],
  ["designer","Designer","Design","Design an interaction and attach a prototype for review.","Design"],
  ["product-designer","Product designer","Design","Turn product requirements into screens and interactions.","Design"],
  ["journey-designer","Journey designer","Design","Map a user's path, decisions and recovery points.","Design,Research"],
  ["content-designer","Content designer","Design","Write and test the labels, instructions and errors in a workflow.","Design"],
  ["design-systems","Design systems specialist","Design","Specify reusable components, tokens and interaction states.","Design,Coding"],
  ["verifier","Verifier","Quality","Independently check a submitted revision against its criteria.","QA"],
  ["accessibility-specialist","Accessibility specialist","Quality","Check keyboard navigation, focus, labels and contrast.","QA,Design"],
  ["test-engineer","Test engineer","Quality","Design regression coverage and reproduce failures.","QA,Coding"],
  ["performance-reviewer","Performance reviewer","Quality","Measure a baseline and compare the effect of a change.","QA,Coding"],
  ["researcher","Researcher","Research","Investigate a question and report evidence with sources.","Research"],
  ["product-researcher","Product researcher","Research","Investigate user needs and summarize findings for product decisions.","Research,Design"],
  ["technical-writer","Technical writer","Research","Write and verify guides from a reader's starting point.","Research"],
  ["ai-evaluator","AI evaluator","Quality","Define representative cases and evaluate model outputs against a rubric.","AI,QA"],
].map(([id,label,category,summary,tags])=>[id!,{label:label!,category:category!,summary:summary!,tags:tags!.split(",")}]));
