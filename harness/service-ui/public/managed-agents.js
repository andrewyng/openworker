import { agentStudio, settleStudioEdits } from "./agent-studio.js";
import { replayComparison } from "./eval-replay.js";
import { esc } from "./observability-data.js";

const endpoint = "/v1/managed-agents";
const encode = encodeURIComponent;
const releasePath = release => "/v1/releases/" + encode(release).replaceAll("%40", "@");
const time = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const date = ms => time.format(ms);
const tabs = [["configure","Configure","settings"],["try","Try agent","terminal"],["versions", "Versions", "layers"], ["assets", "Documents & skills", "file"],
  ["evals", "Evals", "check"], ["rollouts", "Rollouts", "branch"]];
const rootLink = agent => "#agents/" + encode(agent);
const releaseLink = (agent, release) => rootLink(agent) + "/versions?" + new URLSearchParams({version: release});
const evalLink = (agent, replay) => rootLink(agent) + "/evals?" + new URLSearchParams({replay});
const datasetLink = dataset => "#evals/" + encode(dataset.id) + "?version=" + encode(dataset.version);
const pill = (label, tone = "") => `<span class="ma-pill ${tone}">${esc(label)}</span>`;
const label = (agent, release) => agent.versions.find(row => row.release === release)?.label || release;
const viewButton = (text, action, primary = false) =>
  `<button type="button" class="button ${primary ? "ma-primary" : ""}" data-action="managed-${esc(action)}">${esc(text)}</button>`;
const empty = text => `<p class="ma-empty">${esc(text)}</p>`;
const panel = (title, content, actions = "", subtitle = "") =>
  `<section class="ma-panel"><header><div><h2>${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div>${actions}</header>${content}</section>`;
const stage = (agent, release) => agent.production === release ? pill("Production", "ma-green")
  : agent.staging === release ? pill("Staging") : pill("Published");
const releaseName = (agent, release) => release ? `<a href="${releaseLink(agent.id, release)}">${esc(release)} · ${esc(label(agent, release))}</a>` : "Unassigned";
const auditAction = e => `<tr><td>${esc(e.action)}</td><td>${esc(e.actor)}</td><td>${esc(date(e.createdMs))}</td></tr>`;

export function managedDirectory(items, canEdit, icon) {
  return `<div class="ma-view">
    <header class="ma-heading"><div><h1>Agents</h1><p>Manage versions, evaluations, and release channels.</p></div>
    ${canEdit ? viewButton("New agent", "create", true) : ""}</header>
    ${items.length ? `<section class="ma-panel"><table class="ma-table">
      <thead><tr><th>Agent</th><th>Production</th><th>Staging</th></tr></thead>
      <tbody>${items.map(a=>`<tr><td><a class="ma-agent-link" href="${rootLink(a.id)}${!a.production&&!a.staging?"/configure":""}">${icon("agents")}${esc(a.name)}</a><small>${esc(a.id)}</small></td>
      <td>${esc(a.production || "Unassigned")}</td><td>${esc(a.staging || "Unassigned")}</td></tr>`).join("")}</tbody>
    </table></section>` : empty("No versioned agents yet.")}</div>`;
}

function draftSummary(draft) {
  return `<div class="ma-body">
    <h3>System instructions</h3><p class="ma-instructions">${esc(draft.definition.instructions)}</p>
    <h3>Pinned assets</h3>${draft.pins.length ? draft.pins.map(asset => pill(`${asset.id} · v${asset.revision}`)).join(" ") : "<p>No pinned assets</p>"}
    ${definitionDetails(draft.definition)}
  </div>`;
}

function definitionDetails(definition) {
  return `<details class="ma-details"><summary>Tools &amp; runtime</summary>
    <dl><dt>Model</dt><dd>${esc(definition.modelProfile || definition.defaultModel?.model || "Service default")}</dd>
    <dt>Tools</dt><dd>${esc(definition.tools.join(", ") || "None")}</dd>
    <dt>Runtime profiles</dt><dd>${esc(definition.runtimeProfiles.join(", "))}</dd>
    <dt>Allowed principals</dt><dd>${esc(definition.allowedPrincipals?.join(", ") || "Administrators")}</dd></dl></details>`;
}

function versionsView(agent, selected, release, base, canEdit) {
  const draft = selected === "draft" ? agent.draft : null;
  const row = agent.versions.find(v=>v.release === selected);
  const history = `<div class="ma-version-list">
    ${agent.draft ? `<a class="ma-version" href="${releaseLink(agent.id, "draft")}" ${draft ? 'aria-current="page"' : ""}>
      <span><strong>${esc(agent.draft.label)}</strong><small>Unpublished changes</small></span>${pill("Draft", "ma-amber")}</a>` : ""}
    ${agent.versions.map(item=>`<a class="ma-version" href="${releaseLink(agent.id,item.release)}" ${item.release === selected ? 'aria-current="page"' : ""}>
      <span><strong>v${item.version} · ${esc(item.label)}</strong><small>${esc(date(item.createdMs))} · ${esc(item.actor)}</small></span>
      ${stage(agent,item.release)}</a>`).join("")}</div>`;
  let detail = empty("Create a draft to publish the first version.");
  if (draft) {
    const actions = canEdit ? viewButton("Edit draft","edit") + " " + viewButton("Publish version","publish",true) : "";
    detail = panel(draft.label,draftSummary(draft),actions,draft.base ? "Based on " + draft.base : "First version");
  } else if (release && row) {
    const instructions = release.definition.instructions;
    const previous = base?.definition.instructions;
    const changed = previous && previous !== instructions;
    const oldPins = new Map((base?.assets || []).map(asset => [asset.pin.id,asset.pin.revision]));
    const pinned = (release.assets || []).map(asset => {
      const old = oldPins.get(asset.pin.id);
      const revision = old && old !== asset.pin.revision ? `v${old} → v${asset.pin.revision}` : `v${asset.pin.revision}`;
      return `<li><span>${esc(asset.name)}<small>${esc(asset.kind)}</small></span>${pill(revision,"ma-accent")}</li>`;
    }).join("");
    const actions = stage(agent,row.release) + (canEdit && !agent.draft ? " " + viewButton("Copy to draft","copy") : "");
    detail = panel(`v${row.version} · ${row.label}`,`<div class="ma-body">
      <div class="ma-inline"><h3>System instructions</h3>${changed ? pill("Edited","ma-accent") : ""}</div>
      ${changed ? `<p class="ma-diff ma-minus">${esc(previous)}</p><p class="ma-diff ma-plus">${esc(instructions)}</p>` : `<p class="ma-instructions">${esc(instructions)}</p>`}
      <div class="ma-inline"><h3>Pinned assets</h3><a href="${rootLink(agent.id)}/assets">Inspect revisions</a></div>
      ${pinned ? `<ul class="ma-assets">${pinned}</ul>` : "<p>No pinned assets</p>"}
      ${definitionDetails(release.definition)}
      <div class="ma-inline"><h3>Regression suite</h3><a href="${rootLink(agent.id)}/evals">View evaluations</a></div>
      </div>`,actions,row.base ? "Based on " + row.base : release.id);
  }
  return `<div class="ma-columns">${panel("Version history",history)}${detail}</div>`;
}

function assetsView(agent, canEdit) {
  const ids = new Set(agent.assets.map(asset => asset.id));
  const buttons = canEdit ? viewButton("Upload","upload") : "";
  return panel("Asset library",ids.size ? `<div class="ma-asset-list">${[...ids].map(id => {
    const revisions = agent.assets.filter(asset=>asset.id===id);
    return `<details class="ma-details"><summary><strong>${esc(revisions[0].name)}</strong>
      <small>${esc(revisions[0].kind)} · ${revisions.length} revision${revisions.length===1?"":"s"}</small></summary>
      <ul class="ma-assets">${revisions.map(asset=>{
        const pinned = agent.draft?.pins.some(pin=>pin.id===id && pin.revision===asset.revision);
        const action = pinned ? `unpin:${id}` : `pin:${id}:${asset.revision}`;
        return `<li><span>Revision v${asset.revision} ${pinned ? pill("Pinned to draft","ma-accent") : ""}</span>
          <span>${viewButton("Preview",`preview:${id}:${asset.revision}`)}
          ${canEdit && agent.draft ? viewButton(pinned ? "Unpin" : "Pin to draft", action) : ""}</span></li>`;
      }).join("")}</ul></details>`;
  }).join("")}</div>` : empty("Upload a document or a SKILL.md to start the library."),buttons) +
    (canEdit && !agent.draft && ids.size ? empty("Create a draft to change its pinned revisions.") : "");
}

function evalsView(agent, replay, canEdit, canRun, select) {
  const releases = agent.versions.map(v=>[v.release,`v${v.version} · ${v.label}`]);
  const linked = agent.datasets.map((dataset,index)=>[String(index),`${dataset.name} · v${dataset.version}`]);
  const canCompare = canRun && releases.length > 1 && linked.length;
  const defaultBaseline = agent.production || releases.at(-1)?.[0];
  const defaultCandidate = agent.staging && agent.staging !== defaultBaseline
    ? agent.staging : releases.find(([id])=>id!==defaultBaseline)?.[0];
  const preferred = (id) => releases.toSorted(([a],[b])=>Number(b===id)-Number(a===id));
  const form = canCompare ? `<form id="ma-experiment" class="ma-body">
    <div class="ma-settings">${select("Dataset","ma-dataset",linked)}
    ${select("Baseline","ma-baseline",preferred(defaultBaseline))}
    ${select("Candidate","ma-candidate",preferred(defaultCandidate))}</div>
    <div class="ma-inline"><p>Up to four saved cases per replay.</p>${viewButton("Run experiment","experiment",true)}</div></form>`
    : empty("Link a dataset and publish two versions to compare releases.");
  const links = agent.datasets.length ? `<details class="ma-details ma-linked"><summary>Linked datasets</summary>
    <ul class="ma-assets">${agent.datasets.map(dataset=>`<li><a href="${datasetLink(dataset)}">${esc(dataset.name)} · v${dataset.version}</a></li>`).join("")}</ul></details>` : "";
  const history = agent.replays.length ? `<details class="ma-details ma-linked"><summary>Run history</summary><ul class="ma-assets">
    ${agent.replays.map(item=>`<li><a href="${evalLink(agent.id,item.id)}">${esc(item.name)} v${item.request.version} · ${esc(item.request.baseline)} → ${esc(item.request.candidate)}</a><small>${esc(date(item.createdMs))}</small></li>`).join("")}</ul></details>` : "";
  return panel("Run experiment",form+links,canEdit?viewButton("Link dataset","link-dataset"):"") +
    panel("Comparison",(replay ? replayComparison(replay) : empty("Queued experiments appear here.")) + history,
    replay ? `<a href="#evals/replays/${encode(replay.id)}">Open replay</a>` : "");
}

function rolloutComparison(agent, replay) {
  if (!replay) return "";
  const regressions = replay.runs.filter((run,index)=>index%2===1 &&
    replay.runs[index-1].result?.passed && run.result?.passed===false).length;
  const incomplete = replay.runs.some(run=>run.result?.status!=="scored");
  const summary = regressions ? `${regressions} regression${regressions===1?"":"s"}`
    : incomplete ? "Comparison incomplete" : "No regressions in comparison";
  return `<div class="ma-comparison-note">${pill(summary,regressions?"ma-red":incomplete?"ma-amber":"ma-green")}
    <a href="${evalLink(agent.id,replay.id)}">Inspect experiment</a></div>`;
}

function rolloutsView(agent, replay, canActivate, canRun) {
  const production = agent.previousProduction && canActivate ? viewButton("Roll back","rollback") : "";
  const staging = (agent.staging && agent.staging !== agent.production && canActivate ? viewButton("Promote","promote",true) : "") +
    (agent.staging && canRun ? " " + viewButton("Run staging","run-staging") : "");
  const run = canRun && agent.production ? `<div class="ma-run"><code>${esc(agent.id)}@production</code>
    ${viewButton("Run production","run")}</div>` : "";
  return panel("Release channels",`<table class="ma-table"><thead><tr><th>Channel</th><th>Version</th><th>Actions</th></tr></thead>
    <tbody><tr><td>${pill("Production","ma-green")}</td><td>${releaseName(agent,agent.production)}</td><td>${production}</td></tr>
    <tr><td>${pill("Staging")}</td><td>${releaseName(agent,agent.staging)}</td><td>${staging}</td></tr>
    </tbody></table>${run}${rolloutComparison(agent,replay)}`,canActivate && agent.versions.length?viewButton("Set staging","staging"):"","New sessions use the version assigned to their channel.") +
    panel("Release activity",agent.history.length ? `<table class="ma-table"><thead><tr><th>Change</th><th>By</th><th>Date</th></tr></thead>
      <tbody>${agent.history.map(auditAction).join("")}</tbody></table>` : empty("No release activity yet."));
}

export async function managedPage(id, tab, query, ui) {
  await settleStudioEdits();
  const agent = await ui.api(endpoint + "/" + encode(id));
  tab = tabs.some(([key])=>key===tab) ? tab : "versions";
  const selected = query.get("version") || (agent.draft ? "draft" : agent.versions[0]?.release);
  const row = agent.versions.find(v=>v.release===selected);
  const [entry,base] = row && tab==="versions" ? await Promise.all([
    ui.api(releasePath(row.release)),
    row.base ? ui.api(releasePath(row.base)) : null,
  ]) : [null,null];
  const requested = query.get("replay");
  const run = tab === "evals"
    ? (requested ? agent.replays.find(item=>item.id===requested) : agent.replays[0])
    : tab === "rollouts" ? agent.replays.find(item=>
        item.request.candidate===agent.staging && (item.request.baseline===agent.production || item.request.baseline===agent.previousProduction))
      : null;
  const replay = run ? await ui.api("/v1/evals/replays/" + encode(run.id)) : null;
  const studio=["configure","try"].includes(tab)?await agentStudio(agent,tab,query,ui):null;
  const section = studio?.html ?? {
    versions:()=>versionsView(agent,selected,entry,base,ui.canEdit),
    assets:()=>assetsView(agent,ui.canEdit),
    evals:()=>evalsView(agent,replay,ui.canEdit,ui.canRun,ui.select),
    rollouts:()=>rolloutsView(agent,replay,ui.canActivate,ui.canRun),
  }[tab]();
  const latest = agent.versions[0];
  const html = `<div class="ma-view">
    <nav class="ma-crumb" aria-label="Agent breadcrumb"><a href="#agents">Agents</a><span aria-hidden="true"> › </span>${esc(agent.name)}</nav>
    <header class="ma-heading"><div class="ma-title"><span class="ma-mark">${ui.icon("agents")}</span><div><h1>${esc(agent.name)}</h1><p>${esc(agent.id)}</p></div></div>
    ${ui.canEdit && !agent.draft ? viewButton("New version","new",true) : ""}</header>
    ${studio?"":`<div class="ma-strip"><div><small>Production</small>${releaseName(agent,agent.production)}</div>
      <div><small>Latest version</small>${latest ? releaseName(agent,latest.release) : "Unpublished"}</div>
      <div><small>Latest experiment</small>${agent.replays.length ? `<a href="${evalLink(agent.id,agent.replays[0].id)}">${esc(agent.replays[0].name)} · v${agent.replays[0].request.version}</a>` : "No runs yet"}</div></div>`}
    <nav class="ma-tabs" aria-label="Agent sections">${tabs.map(([key,title,icon])=>
      `<a href="${rootLink(id)}/${key}${["try","configure"].includes(key)&&selected&&selected!=="draft"?"?"+new URLSearchParams({version:selected}):""}" ${key===tab?'aria-current="page"':""}>${ui.icon(icon)}${title}</a>`).join("")}</nav>
    <div class="ma-content">${section}</div></div>`;
  return {html, mount:studio?.mount,dispose:studio?.dispose, handle: action => studio && action!=="new" ? studio.handle(action):perform(action,agent,entry,ui), waiting: replay?.runs.some(run=>!run.result)};
}

export async function createManagedAgent(ui) {
  const proposed="agent-"+crypto.randomUUID().slice(0,12);
  const {apps=[]}=await ui.api("/v1/studio/options");
  const begin=async app=>{
    const result=await ui.api(endpoint+"/"+proposed,"POST",{action:"beginDraft",app},crypto.randomUUID());
    document.querySelector("#panel[open]")?.close();
    location.hash=rootLink(result.id)+"/configure";
  };
  if(!apps.length)return begin(null);
  ui.drawer("New agent",ui.select("Application","ma-owner",[["","Cluster workspace"],...apps.map(a=>[a,a])]),()=>begin(value("ma-owner")||null),"Open draft");
}

function value(id) { return document.getElementById(id).value; }
function words(text) { return [...new Set(text.split(",").map(value=>value.trim()).filter(Boolean))]; }

async function perform(action,agent,entry,ui) {
  const {drawer,field,select,mutate,api,render} = ui;
  const path = endpoint + "/" + encode(agent.id);
  const write = (body, done=render) => mutate(path,"POST",body,done);
  const save = (draft, overrides, done) => write({
    action:"saveDraft", expectedRevision: agent.draft?.revision ?? null,
    label:draft.label, definition:draft.definition, pins:draft.pins, base:draft.base, ...overrides,
  },done);
  const openDraft = () => { location.hash = releaseLink(agent.id,"draft"); };
  const [kind,assetId,revision] = action.split(":");
  if (kind === "new" || kind === "edit" || kind === "copy") {
    const source = entry || (agent.versions[0] ? await api(releasePath(agent.versions[0].release)) : null);
    const draft = agent.draft || {label:"",definition:source?.definition || {id:`${agent.id}@draft`,instructions:"", tools:[],
      runtimeProfiles:ui.profiles.filter(p=>p.activated).slice(0,1).map(p=>p.id),allowedPrincipals:[ui.principal]},
      pins:source?.assets?.map(a=>a.pin) || [],base:source?.id ?? null};
    const def = draft.definition;
    drawer(kind==="edit"?"Edit draft":"New version",field("Version name","ma-label",draft.label) +
      field("System instructions","ma-instructions",def.instructions,"textarea") +
      `<details ${def.tools.length?"":"open"}><summary>Tools &amp; runtime</summary>` +
      field("Tools (comma-separated)","ma-tools",def.tools.join(", ")) +
      field("Runtime profiles (comma-separated)","ma-profiles",def.runtimeProfiles.join(", ")) +
      field("Default runtime profile","ma-default-profile",def.defaultRuntimeProfile || def.runtimeProfiles[0] || "", "text",false) +
      field("Managed model profile","ma-model",def.modelProfile || "", "text",false) +
      field("Allowed principals (comma-separated)","ma-principals",(def.allowedPrincipals || []).join(", "),"text",false) +
      "</details>", ()=>{
        const model = value("ma-model").trim() || null;
        const defaults = value("ma-default-profile").trim() || null;
        return save(draft,{label:value("ma-label"),definition:{...def,instructions:value("ma-instructions"),
          tools:words(value("ma-tools")),runtimeProfiles:words(value("ma-profiles")),defaultRuntimeProfile:defaults,
          allowedPrincipals:words(value("ma-principals")),modelProfile:model,defaultModel:model ? null : def.defaultModel ?? null,
        }},kind==="edit"?render:openDraft);
      },"Save draft");
  } else if (kind === "publish") {
    drawer("Publish version", "<p>Publishing freezes the instructions, configuration, and pinned revisions.</p>",
      ()=>write({action:"publish",draftRevision:agent.draft.revision},result=>{
        location.hash=releaseLink(agent.id,result.release);
      }),"Publish version");
  } else if (kind === "upload") {
    drawer("Upload asset", field("Asset ID","ma-asset-id") + field("Name","ma-asset-name") +
      select("Type","ma-asset-kind",[["document","Document"],["skill","Skill"]]) +
      '<label class="field">UTF-8 document or SKILL.md<input id="ma-file" type="file" accept=".md,.txt,text/plain,text/markdown" required></label>',
      async ()=>{
        const file = document.getElementById("ma-file").files[0];
        if (!file || file.size > 8000) throw Error("Choose a UTF-8 file up to 8,000 bytes.");
        const content = new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
        return write({action:"uploadAsset",assetId:value("ma-asset-id"),name:value("ma-asset-name"),
          kind:value("ma-asset-kind"),content});
      },"Upload");
  } else if (kind === "preview") {
    const asset = await api(path+"/assets/"+encode(assetId)+"/"+encode(revision));
    drawer(`${asset.name} · v${asset.pin.revision}`,`<pre>${esc(asset.content)}</pre>`);
  } else if (kind === "pin" || kind === "unpin") {
    const pins = agent.draft.pins.filter(pin=>pin.id!==assetId);
    if (kind === "pin") pins.push({id:assetId,revision:Number(revision)});
    drawer(kind==="pin"?"Pin revision":"Unpin revision",`<p>${esc(assetId)}${revision ? " · v"+esc(revision) : ""}</p>`,
      ()=>save(agent.draft,{pins}),kind==="pin"?"Pin to draft":"Unpin");
  } else if (kind === "link-dataset") {
    const first = await api("/v1/evals/datasets?limit=50");
    let datasets = first.datasets;
    const options = () => datasets.map(d=>[d.id,d.name+" · "+d.owner]);
    drawer("Link dataset",field("Search datasets","ma-link-search","","search",false) +
      viewButton("Search","search-datasets") + select("Dataset","ma-link-id",options()) +
      field("Dataset version","ma-link-version",datasets[0]?.version ?? "","number") +
      '<p class="small-note" id="ma-link-info" aria-live="polite"></p>', ()=>{
        if (!value("ma-link-id")) throw Error("Choose a dataset.");
        return write({action:"linkDataset",dataset:value("ma-link-id"),version:Number(value("ma-link-version"))});
      },"Link dataset");
    const dataset = document.getElementById("ma-link-id");
    const version = document.getElementById("ma-link-version");
    const search = document.getElementById("ma-link-search");
    const action = search.closest("form").querySelector('[data-action="managed-search-datasets"]');
    const info = document.getElementById("ma-link-info");
    const setVersion = () => { version.value = datasets.find(item=>item.id===dataset.value)?.version ?? ""; };
    const describe = (cursor) => {
      info.textContent = !datasets.length ? "No datasets found." : cursor ? "Showing the first 50 matches. Narrow your search to see more." : "";
    };
    dataset.addEventListener("change",setVersion);
    search.maxLength = 100;
    describe(first.next_cursor);
    action.addEventListener("click",async ()=>{
      action.disabled = true;
      try {
        const params = new URLSearchParams({limit:"50",q:search.value.trim()});
        const filtered = await api("/v1/evals/datasets?"+params);
        datasets = filtered.datasets;
        dataset.replaceChildren(...options().map(([id,label])=>new Option(label,id)));
        setVersion();
        describe(filtered.next_cursor);
      } catch {
        info.textContent = "Couldn’t load matching datasets.";
      } finally {
        action.disabled = false;
      }
    });
  } else if (kind === "experiment") {
    const dataset = agent.datasets[Number(value("ma-dataset"))];
    const baseline = value("ma-baseline"), candidate = value("ma-candidate");
    if (baseline===candidate) throw Error("Choose different baseline and candidate releases.");
    drawer("Run experiment",`<p>Replay ${esc(dataset.name)} v${dataset.version} using ${esc(baseline)} and ${esc(candidate)}.</p>`,
      ()=>mutate("/v1/evals/datasets/"+encode(dataset.id)+"/replays","POST",
        {dataset_version:dataset.version,baseline,candidate,runtime_profile:null},result=>{
          location.hash=evalLink(agent.id,result.id);
        }),"Queue replay");
  } else if (kind === "staging" || kind === "promote" || kind === "rollback") {
    const staging = kind==="staging";
    const release = kind==="rollback" ? agent.previousProduction : agent.staging;
    const heading = {staging:"Set staging",promote:"Promote version",rollback:"Roll back"}[kind];
    drawer(heading,staging ? select("Published version","ma-stage",agent.versions.map(v=>[v.release,v.label]))
      : `<p>New production sessions will use <strong>${esc(release)}</strong>. Existing sessions keep their pinned release.</p>`,
      ()=>write({action:"setChannel",channel:staging?"staging":"production",
        release:staging?value("ma-stage"):release,expectedRelease:staging?agent.staging:agent.production}),heading);
  } else if (kind === "run" || kind === "run-staging") {
    return ui.runAgent(agent.id + (kind==="run-staging"?"@staging":"@production"));
  }
}
