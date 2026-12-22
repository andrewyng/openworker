export type HumanRequest = {
  kind:"question"|"review"; prompt:string; choices?:string[]; by:string; taskId?:string; at:string;
  questionId?:string; blocking?:boolean; defaultAnswer?:string; recommended?:number;
};

export function requiresInput(card: {humanRequest?:HumanRequest} | undefined): boolean {
  const request=card?.humanRequest;
  return !!request && (request.kind==="review" || request.blocking!==false);
}
