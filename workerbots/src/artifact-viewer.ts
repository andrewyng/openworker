import { elementTarget, type ElementTarget } from "./artifact-target.js";
import type { ArtifactFeedback, Pin } from "./artifact-feedback.js";
import type { WorkSnapshot } from "./work-board.js";

type Snapshot = {capture:string;targets:ElementTarget[]};
type Draft = {pins:Pin[];comment:string;snapshot?:Snapshot};
let current:{key:string;dialog:HTMLDialogElement;invalidate:()=>void}|undefined;

function node<K extends keyof HTMLElementTagNameMap>(tag:K,text="",cls="") {
  const el=document.createElement(tag);
  if(text)el.textContent=text;
  if(cls)el.className=cls;
  return el;
}

function pinRow(pin:Pin,number:string){
  const row=node("details","","av-note");
  row.setAttribute("name","artifact-pin");
  const summary=node("summary"),snippet=node("span","","av-snippet");
  const label=node("span",pin.target?.label || "Free pin","av-pin-label");
  summary.append(node("span",number,"av-number"),snippet,label);
  const content=node("div","","av-note-body");
  if(pin.target){
    const selector=node("code",pin.target.selector);
    selector.title=pin.target.selector;
    content.append(selector);
  }
  row.append(summary,content);
  function updateSnippet(){
    snippet.textContent=pin.text.trim() || "Add a comment…";
  }
  updateSnippet();
  return {row,content,updateSnippet};
}

function captureFrame(frame:HTMLIFrameElement) {
  return new Promise<Snapshot|undefined>(resolve=>{
    const {port1,port2}=new MessageChannel();
    function done(image?:Snapshot) {
      port1.close();
      clearTimeout(timeout);
      resolve(image);
    }
    const timeout=setTimeout(()=>done(),3000);
    port1.onmessage=({data})=>{
      if(typeof data?.capture!=="string" || data.capture.length>8_000_000 ||
         !data.capture.startsWith("data:image/png;base64,") || !Array.isArray(data.targets))return done();
      const targets:ElementTarget[]=[];
      for(const raw of data.targets.slice(0,600)){
        const target=elementTarget(raw);
        if(target)targets.push(target);
      }
      done({capture:data.capture,targets});
    };
    // An opaque sandbox has no addressable origin. Only transfer a reply port.
    frame.contentWindow?.postMessage("capture","*",[port2]);
  });
}

async function markedImage(src:string,pins:Pin[]) {
  const img=new Image();
  img.src=src;
  await img.decode();
  const canvas=node("canvas");
  let width=Math.min(img.naturalWidth,1800,1600*img.naturalWidth/img.naturalHeight);
  const ctx=canvas.getContext("2d")!;
  for(let pass=0;pass<5;pass++){
    canvas.width=Math.max(1,width);
    canvas.height=Math.max(1,width*img.naturalHeight/img.naturalWidth);
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    const r=Math.min(16,Math.max(8,canvas.width/84));
    ctx.lineWidth=2;
    ctx.strokeStyle="white";
    ctx.font="bold "+r+"px system-ui";
    ctx.textAlign="center";ctx.textBaseline="middle";
    pins.forEach((pin,index)=>{
      const x=Math.max(r,Math.min(canvas.width-r,(pin.target ? pin.target.left+pin.target.width : pin.x)*canvas.width));
      const y=Math.max(r,Math.min(canvas.height-r,(pin.target?.top ?? pin.y)*canvas.height));
      if(pin.target){
        const t=pin.target;
        ctx.strokeStyle="#1859cf";
        ctx.strokeRect(t.left*canvas.width,t.top*canvas.height,t.width*canvas.width,t.height*canvas.height);
        ctx.strokeStyle="white";
      }
      ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);
      ctx.fillStyle="#1859cf";ctx.fill();ctx.stroke();
      ctx.fillStyle="white";ctx.fillText(String(index+1),x,y);
    });
    const data=canvas.toDataURL("image/png").split(",")[1];
    if(data && data.length<1_390_000)return data;
    width*=0.7;
  }
  throw Error("Could not fit this annotated image in 1 MiB.");
}

// Preserve the running frame and in-progress notes across Board polling.
export function artifactViewer(board:WorkSnapshot|undefined,writeKey:string|null|undefined,refresh:()=>Promise<void>) {
  const route=/^#artifact\/(art_[0-9a-f]{64})(?:\/(work-[1-9]\d*))?$/.exec(location.hash);
  const id=route?.[1];
  if(!id || !board){
    current?.dialog.remove();current=undefined;
    return;
  }
  const file=board.artifacts?.find(f=>f.id===id && (!route[2] || route[2]===f.card));
  const shot=!file && board.screenshots?.find(f=>"art_"+f.id===id && (!route[2] || route[2]===f.card));
  const card=board.items.find(c=>c.id===(file?.card || (shot && shot.card)));
  const request=card?.humanRequest;
  const review=request?.kind==="review" && request.questionId && request.prompt.includes("artifact:"+id);
  const key=[location.hash,!!writeKey,request?.questionId,card?.revision,file?.previewUrl].join("|");
  if(current?.key===key)return;
  current?.dialog.remove();
  const dialog=node("dialog","","av");
  dialog.setAttribute("aria-label","Artifact viewer");
  document.body.append(dialog);
  current={key,dialog,invalidate:()=>{current=undefined;dialog.remove();}};
  const back=node("a",card?"← "+card.id:"← Work board","av-back");
  back.href=card?"#task/"+card.id:"#work";
  dialog.oncancel=e=>{e.preventDefault();back.click();};

  if(!card || (!file && !shot)){
    dialog.append(back,node("p","This artifact is unavailable on this Board."));dialog.showModal();return;
  }
  const filename=file?.filename ?? "screenshot.png";
  const raw=file?"artifacts/"+file.id:"images/"+id.slice(4)+".png";
  const visual=!!file?.previewUrl || !!shot || file?.mediaType.startsWith("image/");
  const canEdit=!!writeKey && !!(review || (!request && !card.humanTask));
  const storeKey=["artifact",location.pathname,id,card.id,request?.questionId ?? "note"].join("/");
  let draft:Draft={pins:[],comment:""};
  if(canEdit)try{
    const saved=sessionStorage.getItem(storeKey);
    if(saved)draft=JSON.parse(saved);
  }catch{}
  const {pins}=draft;
  const header=node("header"),left=node("div","","av-identity"),modes=node("div","","av-modes");
  const preview=node("button","Preview"),annotate=node("button","Annotate");
  const download=node("a","Download","av-download");
  download.href=raw;download.download=filename;
  left.append(back,node("span","/"),node("strong",filename));
  if(visual && canEdit)modes.append(preview,annotate);
  header.append(left,modes,download);
  const stage=node("section","","av-stage"),paper=node("div","","av-paper");
  const frame=node("iframe"),picture=node("img"),layer=node("div","","av-layer");
  const outline=node("div","","av-outline");
  const selectMode=node("div","","av-select-mode");
  const snap=node("button","Element"),free=node("button","Free pin");
  selectMode.append(snap,free);
  let snapEnabled=true;
  function changeSelection(enabled:boolean){
    snapEnabled=enabled;
    snap.setAttribute("aria-pressed",String(enabled));
    free.setAttribute("aria-pressed",String(!enabled));
    outline.hidden=true;
  }
  changeSelection(true);
  snap.onclick=()=>changeSelection(true);
  free.onclick=()=>changeSelection(false);
  const pinTarget=node("button","","av-target");
  pinTarget.setAttribute("aria-label","Add a pin at the center or click a spot on the design");
  const rail=node("aside"),notes=node("div","","av-notes"),footer=node("footer");
  const heading=node("h2",review?"Design review":"Feedback");
  const status=node("p","","av-status");
  status.setAttribute("role","status");
  const hint=node("p","","av-hint");
  const general=node("textarea"),list=node("div","","av-list");
  general.placeholder="Add a comment…";
  general.setAttribute("aria-label","General feedback");
  general.value=draft.comment;
  general.rows=3;
  const send=node("button",review?"Request changes":"Send feedback");
  const approve=node("button","Approve design","av-primary");
  const history=card.artifactFeedback?.filter(f=>f.artifactId===id) ?? [];
  const title=node("div","","av-heading");
  title.append(heading,node("span",file?.agent || (shot && shot.agent) || "Team"));
  rail.append(title,notes,footer);
  dialog.append(header,stage,rail);
  let annotating=false,busy=false;
  const imageReady=()=>{paper.style.aspectRatio=picture.naturalWidth+" / "+picture.naturalHeight;};
  picture.alt=file?.caption || (shot && shot.caption) || filename;
  picture.onload=imageReady;
  if(file?.previewUrl){
    frame.title="Interactive mock";
    frame.sandbox.add("allow-scripts");
    frame.referrerPolicy="no-referrer";
    frame.src=file.previewUrl+"?frame";
    paper.append(frame);
  } else if(visual){
    picture.src=raw;
  } else if(/\.(md|txt|json|csv|log|css|js|ts)$/i.test(filename)){
    const text=node("pre","Loading…");
    paper.append(text);
    void fetch(raw).then(r=>r.ok?r.text():Promise.reject()).then(body=>text.textContent=body)
      .catch(()=>text.textContent="Could not load this artifact.");
  } else paper.append(node("p","Download this file to open it."));
  if(visual)paper.append(picture,layer);
  stage.append(paper);
  const summary=node("p",request && review ? request.prompt.replace(/\[([^\]]+)\]\(artifact:[^)]+\)/g,"$1") : card.title,"av-summary");
  notes.append(summary);
  function previous(entry:ArtifactFeedback){
    const block=node("section","","av-previous");
    block.append(node("strong",entry.action==="approve"?"Design approved":entry.action==="changes"?"Changes requested":"Feedback sent"));
    if(entry.imageId){
      const link=node("a","Open annotated image");
      link.href="feedback/"+entry.imageId+".png";link.target="_blank";link.rel="noopener noreferrer";
      const img=node("img");img.src=link.href;img.alt="Annotated design";link.prepend(img);
      block.append(link);
    }
    entry.pins.forEach((pin,i)=>{
      const {row,content}=pinRow(pin,String(i+1));
      content.append(node("p",pin.text));
      block.append(row);
    });
    if(entry.comment)block.append(node("p",entry.comment));
    notes.append(block);
  }
  if(canEdit){
    notes.append(selectMode,hint,list);
    footer.append(status,general,send);
    if(review)footer.append(approve);
  }else{
    const help=node("p",writeKey?"Open the current review on the ticket to respond.":"View only. Use /board in the terminal to open the Board in operator mode and leave feedback.","av-hint");
    notes.append(help);
  }
  history.slice().reverse().forEach(previous);
  function update(){
    const edits=!!general.value.trim() || !!pins.length;
    approve.disabled=busy || edits;
    send.disabled=busy || !edits || pins.some(p=>!p.text.trim());
    send.classList.toggle("av-primary",edits);
    send.textContent=(review?"Request changes":"Send feedback")+(pins.length?" ("+pins.length+")":"");
    general.disabled=busy;
    annotate.disabled=busy;preview.disabled=busy;
    layer.inert=busy;list.inert=busy;
    selectMode.hidden=!annotating || !draft.snapshot?.targets.length;
    hint.textContent=annotating ? (!selectMode.hidden && snapEnabled ?
      "Select an element or click empty space to pin a comment." : "Click the design to place a numbered pin.") :
      pins.length ? "Choose Annotate to return to your pinned view." :
      visual ? "Try the design, then choose Annotate to pin feedback." : "Leave feedback below.";
  }
  function save(){
    draft.comment=general.value;
    try{
      if(pins.length || draft.comment)sessionStorage.setItem(storeKey,JSON.stringify(draft));
      else sessionStorage.removeItem(storeKey);
    }catch{status.textContent="This draft cannot be saved across reloads.";}
    update();
  }
  function collapsePin(){
    const open=notes.querySelector<HTMLDetailsElement>(".av-note[open]");
    if(open)open.open=false;
  }
  general.onfocus=collapsePin;
  dialog.addEventListener("click",event=>{
    if(!(event.target as Element).closest(".av-note,.av-pin,.av-target"))collapsePin();
  });
  function drawPins(focus=-1){
    if(canEdit)layer.replaceChildren(pinTarget,outline);
    list.replaceChildren();
    pins.forEach((pin,index)=>{
      const number=String(index+1);
      const marker=node("button",number,"av-pin");
      marker.style.left="clamp(13px, "+100*(pin.target ? pin.target.left+pin.target.width : pin.x)+"%, 100% - 13px)";
      marker.style.top="clamp(13px, "+100*(pin.target?.top ?? pin.y)+"%, 100% - 13px)";
      marker.setAttribute("aria-label","Edit pin "+number);
      const {row,content,updateSnippet}=pinRow(pin,number);
      const text=node("textarea"),remove=node("button","×");
      text.setAttribute("aria-label","Pin "+number+" feedback");
      text.placeholder="What should change?";text.rows=4;text.value=pin.text;
      text.oninput=()=>{pin.text=text.value;updateSnippet();save();};
      text.onfocus=()=>{marker.classList.add("active");highlight(pin.target);};
      text.onblur=()=>{marker.classList.remove("active");highlight();};
      function edit(){
        row.open=true;
        text.focus();
        row.scrollIntoView({block:"nearest"});
      }
      marker.onclick=edit;
      remove.setAttribute("aria-label","Remove pin "+number);
      remove.onclick=()=>{pins.splice(index,1);drawPins();save();};
      content.append(text,remove);
      layer.append(marker);list.append(row);
      if(index===focus)edit();
    });
    update();
  }
  function highlight(t?:ElementTarget){
    outline.hidden=!t;
    if(!t)return;
    Object.assign(outline.style,{left:t.left*100+"%",top:t.top*100+"%",width:t.width*100+"%",height:t.height*100+"%"});
  }
  function at(x:number,y:number){
    if(snapEnabled)return draft.snapshot?.targets.find(t=>x>=t.left && x<=t.left+t.width && y>=t.top && y<=t.top+t.height);
  }
  pinTarget.onpointermove=e=>{
    const r=pinTarget.getBoundingClientRect();
    highlight(at((e.clientX-r.left)/r.width,(e.clientY-r.top)/r.height));
  };
  pinTarget.onpointerleave=()=>highlight();
  pinTarget.onclick=e=>{
    if(pins.length>=20){status.textContent="You can add up to 20 pins.";return;}
    const rect=pinTarget.getBoundingClientRect();
    const x=e.detail?(e.clientX-rect.left)/rect.width:0.5,y=e.detail?(e.clientY-rect.top)/rect.height:0.5;
    pins.push({x,y,text:"",target:at(x,y)});
    drawPins(pins.length-1);save();
  };
  function setMode(active:boolean){
    annotating=active;
    preview.setAttribute("aria-pressed",String(!active));annotate.setAttribute("aria-pressed",String(active));
    layer.hidden=!active;
    picture.hidden=!!file?.previewUrl && !(active && draft.snapshot?.capture);
    frame.hidden=!picture.hidden;
    paper.classList.toggle("av-fixed",visual && !picture.hidden);
    if(!picture.hidden && picture.naturalWidth)imageReady();
    else paper.style.aspectRatio="";
    update();
  }
  general.oninput=save;
  preview.onclick=()=>setMode(false);
  annotate.onclick=async()=>{
    if(annotating)return;
    if(file?.previewUrl && !pins.length){
      busy=true;update();status.textContent="Preparing the current view…";
      draft.snapshot=await captureFrame(frame);
      if(draft.snapshot?.capture){
        picture.src=draft.snapshot?.capture;
        try{await picture.decode();}catch{draft.snapshot=undefined;}
      }
      status.textContent=draft.snapshot?.capture?"":"Snapshot unavailable. Pins will be sent with their positions and text.";
      busy=false;
    }
    setMode(true);
  };
  if(draft.snapshot?.capture)picture.src=draft.snapshot?.capture;
  drawPins();setMode(!!pins.length);
  dialog.showModal();
  async function submit(action:"approve"|"changes"|"comment"){
    if(busy || !card || !writeKey || !id)return;
    busy=true;update();status.textContent="Sending…";
    try {
      const source=file?.previewUrl ? draft.snapshot?.capture : raw;
      const image=pins.length && source ? await markedImage(source,pins) : undefined;
      const response=await fetch("api/cards/"+card.id+"/respond",{method:"POST",
        headers:{"Content-type":"application/json","X-OpenWorker-Write":writeKey},
        body:JSON.stringify({action,revision:card.revision,questionId:request?.questionId,
          artifactId:id,pins,comment:general.value,image})});
      if(!response.ok)throw Error((await response.json()).error);
      try{sessionStorage.removeItem(storeKey);}catch{}
      if(current?.dialog===dialog)current.invalidate();
      await refresh();
    }catch(error){
      status.textContent=error instanceof Error?error.message:"Cannot confirm delivery. Check the ticket.";
      busy=false;update();
    }
  }
  send.onclick=()=>submit(review?"changes":"comment");
  approve.onclick=()=>submit("approve");
}
