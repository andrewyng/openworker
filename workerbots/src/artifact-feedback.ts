import { elementTarget, type ElementTarget } from "./artifact-target.js";
import type { Json } from "@openworkerai/harness-sdk";
import { UsageError } from "./config.js";
import { artifactBytes, artifactMediaType } from "./ticket-artifacts.js";

export type Pin = {x:number;y:number;text:string;target?:ElementTarget};
export type ArtifactFeedback = {
  artifactId:string;
  at:string;
  action:"changes"|"approve"|"comment";
  pins:Pin[];
  comment:string;
  imageId?:string;
  taskId?:string;
};

export function parseFeedback(args:Record<string,Json>,taskId?:string) {
  const {artifactId,pins,action}=args;
  if(typeof artifactId!=="string" || !/^art_[a-f0-9]{64}$/.test(artifactId) ||
     !Array.isArray(pins) || pins.length>20 || (action!=="approve" && action!=="changes" && action!=="comment"))
    throw new UsageError("Choose an artifact and add up to 20 pins.");
  const comment=typeof args.comment==="string" ? args.comment.trim() : "";
  const points=pins.map(p=>{
    if(!p || typeof p!=="object" || Array.isArray(p) ||
       typeof p.x!=="number" || typeof p.y!=="number" || !Number.isFinite(p.x) || !Number.isFinite(p.y) ||
       p.x<0 || p.x>1 || p.y<0 || p.y>1 || typeof p.text!=="string" || !p.text.trim())
      throw new UsageError("Add a comment to each pin.");
    const target=elementTarget(p.target);
    if(p.target!==undefined && (!target || p.x<target.left || p.x>target.left+target.width ||
      p.y<target.top || p.y>target.top+target.height))throw new UsageError("Invalid element selection.");
    return {x:p.x,y:p.y,text:p.text.trim(),target};
  });
  if(action==="approve" && (points.length || comment))
    throw new UsageError("Request changes to send feedback or clear your draft before approving.");
  if(action!=="approve" && !points.length && !comment)throw new UsageError("Add a pin or comment first.");
  const image=args.image===undefined ? undefined : artifactBytes(args.image);
  if(args.image!==undefined && (!points.length || !image || artifactMediaType(image)!=="image/png"))
    throw new UsageError("Invalid feedback image. Use a PNG up to 1 MiB.");
  const feedback:ArtifactFeedback={artifactId,taskId,at:new Date().toISOString(),
    action,comment,pins:points};
  return {feedback,image};
}

export function feedbackNote(feedback:ArtifactFeedback,filename:string) {
  const {pins,comment,imageId}=feedback;
  const note=[filename,comment,...pins.map((p,i)=>
    "Pin "+(i+1)+" ("+Math.round(p.x*100)+"% across, "+Math.round(p.y*100)+"% down)"+
    (p.target?" · "+p.target.label+" ["+p.target.selector+"]":"")+" — "+p.text),
    imageId && "Annotated image available via work.read_attachment with message "+imageId
  ].filter(Boolean).join("\n");
  if(Buffer.byteLength(note)>4000)throw new UsageError("Shorten feedback to fit 4,000 bytes including pin locations.");
  return note;
}
