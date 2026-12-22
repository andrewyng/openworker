// The sandbox supplies descriptive hints only. Never run a selector on the Board.
export type ElementTarget = {
  label:string; selector:string; left:number; top:number; width:number; height:number;
};

export function elementTarget(input:unknown):ElementTarget|undefined {
  if(!input || typeof input!=="object")return;
  const {label,selector,left,top,width,height}=input as ElementTarget;
  if(typeof label!=="string" || !label || label.length>80 || typeof selector!=="string" ||
    !selector || selector.length>240 || /[\x00-\x1f\x7f-\x9f]/.test(label+selector))return;
  if(![left,top,width,height].every(n=>Number.isFinite(n) && n>=0 && n<=1) ||
    !width || !height || left+width>1.000001 || top+height>1.000001)return;
  return {label,selector,left,top,width,height};
}
