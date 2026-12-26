import { Writable } from "node:stream";
import type { Style } from "./render.js";

const at = (row:number, column=1) => "\x1b["+row+";"+column+"H";
const graphemes = new Intl.Segmenter(undefined,{granularity:"grapheme"});

function inputLayout(value:string, cursor:number, width:number) {
  const lines=[""];
  let column=0, row=0, caret={row:0,column:0};
  for(const {segment,index} of graphemes.segment(value)) {
    const wide=/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff60]/u.test(segment);
    const cells=wide?2:/^\p{Mark}+$/u.test(segment)?0:1;
    if (column+cells>width) {lines.push("");row++;column=0;}
    if(index<=cursor)caret={row,column};
    if(segment==="\n"){lines.push("");row++;column=0;}
    else {lines[row]+=segment.replace(/[\x00-\x1f\x7f]/g," ");column+=cells;}
  }
  if(cursor===value.length)caret={row,column};
  return {lines,caret};
}

const printable = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
  c => c === "\t" ? "⇥" : "\\u{" + c.codePointAt(0)!.toString(16) + "}");

function wrapQuestion(text:string, columns:number):string[] {
  const width=Math.max(2,columns);
  const lines:string[]=[];
  let line="", used=0;
  for(const word of printable(text).split(/\s+/)){
    if(!word)continue;
    const layout=inputLayout(word,word.length,width);
    if(line && (layout.lines.length>1 || used+1+layout.caret.column>width)){
      lines.push(line);
      line="";
      used=0;
    }
    if(line){line+=" ";used++;}
    lines.push(...layout.lines.slice(0,-1));
    line+=layout.lines.at(-1);
    used+=layout.caret.column;
  }
  lines.push(line);
  return lines;
}

export interface ApprovalPanel {
  title: string;
  path: string;
  selected: number;
  command?: boolean;
  diff?: boolean;
  numbered?: boolean;
  question?: {custom: boolean; recommended?: number; ticket?:boolean};
  details: readonly string[];
  choices: readonly string[];
  answer: string;
  cursor: number;
  page: number;
}

/** Reserve the bottom rows for editing. Transcript writes resume at their saved cursor. */
export class TerminalDock extends Writable {
  private height=0;
  // Set once the dock has been taken down: text written since then sits at the live caret.
  private released=false;
  private terminalRows=0;
  private terminalColumns=0;
  private lastRows:string[]=[];
  private cursor="";
  private editRow=0;
  private editColumn=1;
  private midLine=false;
  approvalPage = 0;
  private wrappedPreview?: { source: readonly string[]; width: number; rows: {text:string; line:number; gutter:number}[] };
  constructor(private readonly terminal:NodeJS.WriteStream,private readonly style:Style){super();}
  get columns(){return this.terminal.columns || 80;}
  get rows(){return this.terminal.rows || 24;}

  override _write(chunk:Buffer,_encoding:BufferEncoding,done:()=>void){
    const text=chunk.toString();
    // A transient spinner can be repainted. Preserve a partial reply across resizes.
    if(text)this.midLine=!text.endsWith("\n") && !text.startsWith("\r\x1b[2K");
    this.terminal.write(this.height ? "\x1b8"+text+"\x1b7"+this.cursor : text);
    done();
  }

  draw(prompt:string, value:string, cursor:number, status:string, suggestions:string[],force=false,approval?:ApprovalPanel){
    const width=Math.max(4,this.columns-1);
    if(approval?.question){
      this.wrappedPreview=undefined;
      this.drawQuestion(approval,width,force);
      return;
    }
    const prefix=prompt.replace(/\x1b\[[0-9;]*m/g,"");
    const {lines,caret}=inputLayout(value,cursor,Math.max(2,width-prefix.length));
    const maxInput=Math.max(1,Math.min(3,this.rows-5));
    const first=Math.max(0,caret.row-maxInput+1);
    const visible=lines.slice(first,first+maxInput);
    const extra=suggestions.slice(0,Math.max(0,this.rows-visible.length-5));
    let answerRow: number | undefined;
    let answerColumn = 1;
    if (approval) {
      const budget = Math.max(0, this.rows - visible.length - 5);
      const freeText = approval.selected === approval.choices.length - 1;
      let choiceRow = 0;
      const choices = approval.choices.flatMap((label, i) => {
        const selected = approval.selected === i;
        const prefix = (selected ? "› " : "  ") + (i + 1) + ". ";
        const row = prefix + printable(label);
        if (selected && freeText && !approval.command) {
          const lead = (row + "   ").slice(0, Math.max(0, width - 3));
          const room = width - lead.length;
          const input = inputLayout(approval.answer, approval.cursor, room);
          answerColumn = lead.length + input.caret.column + 1;
          const placeholder = "Type a reason (optional)";
          return [this.style.cyan(lead) + (approval.answer ? input.lines[input.caret.row] : this.style.dim(placeholder.slice(0, room)))];
        }
        if (i < approval.selected) choiceRow++;
        const text=row.slice(0,width);
        return [selected ? this.style.cyan(text) : text];
      });
      const heading = printable([approval.title, approval.path].filter(Boolean).join(" "));
      const headerRows = inputLayout(heading, 0, width).lines;
      const controls = choices.length + Number(Boolean(approval.command));
      // Give a very long path the same pager as the file when it cannot fit above it.
      const pinHeader = budget - controls - headerRows.length >= 2;
      const pinned = pinHeader ? headerRows : [];
      const freeRows = budget - controls - pinned.length;
      const gapBeforePreview = pinned.length > 0 && freeRows >= 3;
      const gapBeforeChoices = freeRows >= 4;
      let wrapped = this.wrappedPreview;
      if (!wrapped || wrapped.source !== approval.details || wrapped.width !== width) {
        wrapped = {source: approval.details, width, rows: approval.details.flatMap((line, i) => {
          let remaining = approval.numbered ? /^ *\d+ /.exec(line)?.[0].length ?? 0 : 0;
          return inputLayout(printable(line), 0, width).lines.map(text => {
            const gutter = Math.min(remaining, text.length);
            remaining -= gutter;
            return {text, line: i + 1, gutter};
          });
        })};
        this.wrappedPreview = wrapped;
      }
      const preview = pinHeader ? wrapped.rows : [...headerRows.map(text => ({text, line:0, gutter:0})), ...wrapped.rows];
      const available = Math.max(1, Math.min(9, freeRows - Number(gapBeforePreview) - Number(gapBeforeChoices)));
      const paged = preview.length > available;
      const perPage = Math.max(1, available - Number(paged));
      const pages = Math.max(1, Math.ceil(preview.length / perPage));
      this.approvalPage = Math.max(0, Math.min(approval.page, pages - 1));
      const shown = preview.slice(this.approvalPage * perPage, (this.approvalPage + 1) * perPage);
      extra.push(...pinned.map(row => this.style.bold(row)));
      if (gapBeforePreview) extra.push("");
      for (const row of shown) {
        const source = approval.diff && row.line ? approval.details[row.line - 1] ?? "" : "";
        const sign = /^(?:\s*\d+ )?([+-])/.exec(source)?.[1];
        const tint = sign === "+" ? this.style.addition : sign === "-" ? this.style.removal : undefined;
        const cells = tint ? inputLayout(row.text, row.text.length, width).caret.column : 0;
        const gutter = row.gutter ? this.style.dim(row.text.slice(0, row.gutter)) : "";
        const content = row.text.slice(row.gutter);
        extra.push(gutter + (tint ? tint(content + " ".repeat(Math.max(0,width-cells))) : content));
      }
      if (paged && available > 1) {
        const start = shown[0]?.line ?? 0, end = shown.at(-1)?.line ?? 0;
        const range = start ? `Lines ${start}–${end} of ${approval.details.length}` : "Target path";
        extra.push(this.style.dim(`${range} · PgUp/PgDn · ${this.approvalPage + 1}/${pages}`.slice(0,width)));
      }
      if (gapBeforeChoices) extra.push("");
      answerRow = extra.length + choiceRow;
      extra.push(...choices);
      if (approval.command) {
        const prefix = "  Command: ";
        const command = inputLayout(approval.answer, approval.cursor, Math.max(2, width - prefix.length));
        answerRow = extra.length;
        answerColumn = prefix.length + command.caret.column + 1;
        extra.push(prefix + command.lines[command.caret.row]);
      }
      if (extra.length > budget) {
        const removed = extra.length - budget;
        extra.splice(0, removed);
        answerRow = Math.max(0, answerRow - removed);
      }
    } else {
      this.wrappedPreview = undefined;
    }
    const rule=this.style.dim("─".repeat(width));
    const rows=[...extra,rule,...visible.map((line,i)=>(i===0?prompt:" ".repeat(prefix.length))+line),rule,status];
    const inputRow=answerRow ?? (extra.length+1+caret.row-first);
    this.paint(rows,inputRow,answerRow === undefined ? prefix.length+caret.column+1 : answerColumn,force);
  }

  private drawQuestion(panel:ApprovalPanel,width:number,force:boolean) {
    const {style}=this;
    const limit=Math.max(3,this.rows-2);
    const rule=style.dim("─".repeat(width));
    const heading="  Ask · "+printable(panel.title);
    const header=limit>=6 ? [style.bold(inputLayout(heading,0,width).lines[0]!)] : [];
    if(limit>=8)header.unshift(rule);
    const bottom=limit>=8 ? [rule] : [];
    const room=limit-header.length-bottom.length-1; // leave the keyboard hint visible
    const question=panel.details.flatMap(line=>wrapQuestion(line,width-4).map(s=>"  "+style.bold(s)));
    const options:string[][]=[];
    const labelSizes:number[]=[];
    const typing=panel.question?.custom && panel.selected===panel.choices.length-1;
    let caretRow=0, caretColumn=1;
    for(const [i,choice] of panel.choices.entries()){
      const selected=i===panel.selected;
      const custom=panel.question?.custom && i===panel.choices.length-1;
      const [label,...description]=choice.split(/\n| — /);
      const prefix=(selected?"  › ":"    ")+(i+1)+". ";
      const indent=" ".repeat(prefix.length);
      const columns=width-indent.length;
      const title=(label ?? "")+(panel.question?.recommended===i?" (Recommended)":"");
      const rows=custom && panel.choices.length===1 ? [] : wrapQuestion(title,columns).map((text,n)=>{
        const option=(n===0?prefix:indent)+text;
        return selected ? style.cyan(option) : custom ? style.dim(option) : option;
      });
      labelSizes.push(rows.length);
      if(description.length) {
        rows.push(...wrapQuestion(description.join(" "),columns).map(line=>style.dim(indent+line)));
      }
      if(selected && custom){
        const field="    › ";
        const input=inputLayout(panel.answer,panel.cursor,Math.max(2,width-field.length));
        const first=Math.max(0,input.caret.row-2);
        caretRow=rows.length+input.caret.row-first;
        caretColumn=field.length+input.caret.column+1;
        rows.push(...input.lines.slice(first,first+3).map((line,n)=>
          (n===0 ? style.cyan(field) : " ".repeat(field.length))+
          (panel.answer ? line : style.dim("Your answer…".slice(0,Math.max(0,width-field.length))))));
      }
      options.push(rows);
    }

    // Use blank lines when the terminal has room. On short screens, keep the
    // selected answer on screen and let Page Up/Down move through long questions.
    const count=()=>options.reduce((n,lines)=>n+lines.length,0);
    if(question.length+count()>room){
      // Prefer whole choices over the tail of a previous choice’s description.
      options.forEach((lines,i)=>{ if(i!==panel.selected)lines.splice(labelSizes[i]!); });
    }
    const spare=room-question.length-count();
    const gapBeforeChoices=spare>=1;
    const gapAfterHeading=spare>=2;
    const gapBeforeHint=spare>=3;
    const separate=spare>=3+options.length-1;
    const choices:string[]=[];
    for(const [i,lines] of options.entries()){
      if(i && separate)choices.push("");
      if(i===panel.selected)caretRow+=choices.length;
      choices.push(...lines);
    }
    const available=room-Number(gapAfterHeading)-Number(gapBeforeChoices)-Number(gapBeforeHint);
    const perPage=Math.max(1,available-Math.min(choices.length,Math.ceil(available/2)));
    const pages=Math.ceil(question.length/perPage);
    this.approvalPage=Math.min(panel.page,Math.max(0,pages-1));
    const rows=[...header];
    if(gapAfterHeading)rows.push("");
    rows.push(...question.slice(this.approvalPage*perPage,(this.approvalPage+1)*perPage));
    if(gapBeforeChoices)rows.push("");
    const capacity=Math.max(1,limit-rows.length-1-bottom.length-Number(gapBeforeHint));
    const start=Math.max(0,Math.min(choices.length-capacity,caretRow-Math.floor(capacity/2)));
    const inputRow=rows.length+caretRow-start;
    rows.push(...choices.slice(start,start+capacity));
    if(gapBeforeHint)rows.push("");
    const page=pages>1 ? " · PgUp/PgDn "+(this.approvalPage+1)+"/"+pages : "";
    const controls=(panel.choices.length>1 ? "↑↓ Navigate · " : "")+(typing?"Enter Send":"Enter Select")+(panel.question?.ticket?" · Esc Answer later":" · Esc Cancel");
    const hint=typing && Buffer.byteLength(panel.answer.trim())>4000 ? "Shorten your answer to 4,000 bytes"
      : (width>=controls.length+page.length+2 ? controls : "↑↓ · Enter · Esc")+page;
    rows.push(style.dim(("  "+hint).slice(0,width)),...bottom);
    this.paint(rows,inputRow,caretColumn,force);
  }

  private paint(rows:string[],inputRow:number,inputColumn:number,force:boolean){
    const top=Math.max(2,this.rows-rows.length+1);
    const resized=this.rows!==this.terminalRows || this.columns!==this.terminalColumns;
    const layoutChanged=this.height!==rows.length || resized;
    let out="";
    if(layoutChanged){
      if(this.height && resized){
        // tmux can reset the scroll region and leave the saved cursor inside
        // the dock. Locate the old dock from the live caret instead, allowing
        // for long rules and menu rows that wrapped when the pane narrowed.
        let up=this.editRow;
        if(this.columns<this.terminalColumns){
          const cols=Math.max(1,this.columns);
          up+=Math.floor((this.editColumn-1)/cols);
          for(const row of this.lastRows.slice(0,this.editRow)){
            const plain=row.replace(/\x1b\[[0-9;]*m/g,"");
            up+=inputLayout(plain,0,cols).lines.length-1;
          }
        }
        out+="\x1b7\x1b[r\x1b8\r"+(up ? "\x1b["+up+"A" : "")+"\x1b[J";
        // Make room below the transcript, scrolling only if necessary. Resume a
        // partially streamed line on a fresh row rather than overwriting it.
        if(!this.midLine)out+="\x1b[A";
        const reserve=this.rows-top+1;
        out+="\x1bD".repeat(reserve)+"\x1b["+reserve+"A\x1b7";
      } else if(this.height){
        const oldTop=Math.max(1,Math.min(this.rows,this.terminalRows-this.height+1));
        if (top < oldTop) {
          // Scroll only as far as necessary to keep the saved transcript cursor
          // above the new panel. IND preserves its column during streamed text.
          const delta = oldTop - top;
          out += "\x1b8" + "\x1bD".repeat(delta) + "\x1b[" + delta + "A\x1b7";
        }
        out+=at(Math.max(1,Math.min(oldTop,top)))+"\x1b[J";
      }
      if(!this.height && this.released){
        // The dock comes back after a menu or plain prompt. Scroll the text written
        // meanwhile clear of the dock rows instead of painting over it.
        const reserve=this.rows-top+1;
        out+="\x1bD".repeat(reserve)+"\x1b["+reserve+"A\x1b7";
      }
      out+="\x1b[1;"+(top-1)+"r"+(this.height || this.released ? "\x1b8" : at(top-1)+"\x1b7");
      this.released=false;
      this.height=rows.length;this.terminalRows=this.rows;this.terminalColumns=this.columns;
    }
    for(const [i,line] of rows.entries()){
      if(i!==inputRow && (layoutChanged || force || this.lastRows[i]!==line))
        out+=at(top+i)+line+"\x1b[K";
    }
    if(layoutChanged || force || this.lastRows[inputRow]!==rows[inputRow])
      out+=at(top+inputRow)+rows[inputRow]+"\x1b[K";
    this.editRow=inputRow;
    this.editColumn=Math.min(this.columns,inputColumn);
    const position=at(top+inputRow,this.editColumn);
    if(out || position!==this.cursor)this.terminal.write(out+position);
    this.cursor=position;
    this.lastRows=rows;
  }

  release(){
    if(!this.height)return;
    const top=Math.max(2,this.rows-this.height+1);
    this.terminal.write(at(top)+"\x1b[J\x1b[r\x1b8");
    this.height=0;this.lastRows=[];this.cursor="";this.released=true;
  }
}
