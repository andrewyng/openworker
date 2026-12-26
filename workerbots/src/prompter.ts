import { createInterface, emitKeypressEvents, type Key, type Interface } from "node:readline";
import { PassThrough, Writable, type Readable } from "node:stream";
import type { ReadStream } from "node:tty";
import type { ApprovalPanel, TerminalDock } from "./terminal-dock.js";
import { makeStyle } from "./render.js";
import { approvalLabels, readJson, writeJsonAtomic } from "./config.js";

export interface Io {
  input: Readable;
  output: Writable;
  /** True when a person is typing at a terminal. */
  isTTY: boolean;
  color: boolean;
  interactiveChoices?: boolean;
}

/** Returned by `ask` when the person pressed Ctrl-C. */
export const INTERRUPTED = Symbol("interrupted");
export type Line = string | null | typeof INTERRUPTED;

/** Lets readline echo keystrokes only while a prompt is open, so typing during a turn does not garble the output. */
class Gate extends Writable {
  open = true;
  constructor(private readonly target: Writable) {
    super();
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    if (this.open) this.target.write(chunk);
    done();
  }
  get columns(): number | undefined {
    return (this.target as Writable & { columns?: number }).columns;
  }
  get rows(): number | undefined {
    return (this.target as Writable & { rows?: number }).rows;
  }
  get isTTY(): boolean {
    return (this.target as Writable & { isTTY?: boolean }).isTTY === true;
  }
}

/** Reads lines from the person: prompts, approvals and answers. */
export class Prompter {
  private readonly rl: Interface;
  private readonly interactiveKeys: boolean;
  private secret?: { input: PassThrough; reader: Interface };
  private readonly gate: Gate;
  private readonly queue: string[] = [];
  private waiter: ((line: Line) => void) | undefined;
  private ended = false;
  private asking = false;
  private collecting = false;
  onBoard?: () => void;
  /** Esc or Ctrl-C during a foreground turn. */
  onInterrupt: (() => void) | undefined;

  private composer?: {details?:readonly string[];expanded?:boolean; status: string; prompt: string; choices?:readonly string[] };
  onCycleMode?:()=>void;
  private busy?: {status:string; send:(line:string)=>void};
  private approval?: Pick<ApprovalPanel, "title" | "path" | "details" | "diff" | "numbered" | "question" | "page"> & { draft: string; draftCursor: number; command?: boolean };
  private selected = 0;
  private dismissed = false;
  private disconnect?: () => void;
  private cancelField = false;
  private pickKey?: (key: Key)=>void;

  constructor(
    private readonly io: Io,
    private readonly historyFile?: string,
    private readonly commands: [string, string][] = [],
    private readonly dock?:TerminalDock,
    private readonly tickets?: () => readonly {id:string; title:string}[],
  ) {
    this.gate = new Gate(io.output);
    const history = historyFile ? readJson<string[]>(historyFile, []) : [];
    const terminal = io.input as ReadStream;
    const keys = io.isTTY ? new PassThrough() : undefined;
    this.interactiveKeys = io.isTTY && Boolean(commands.length || io.interactiveChoices) && process.env.TERM !== "dumb";
    this.rl = createInterface({
      input: keys ?? io.input,
      output: this.gate,
      terminal: io.isTTY,
      historySize: historyFile ? 200 : 0,
      history: Array.isArray(history) ? history.filter((h) => typeof h === "string") : [],
      completer: (line: string): [string[], string] =>
        line.startsWith("/") ? [commands.map(([name]) => name.split(" ")[0]!).filter(c => c.startsWith(line)), line] : [[], line],
    });
    if (keys) {
      const raw = terminal.isRaw;
      emitKeypressEvents(terminal);
      terminal.setRawMode?.(true);
      const handle = (text: string | undefined, key: Key) => {
        if (this.secret) {
          this.secret.input.emit("keypress", text, key);
          return;
        }
        if(key.name==="f2" && this.onBoard && this.composer){
          this.onBoard();
          return;
        }
        if(this.composer?.details?.length && key.ctrl && key.name==="o"){
          this.composer.expanded=!this.composer.expanded;this.refreshComposer(true);return;
        }
        if(this.cancelField && key.name==="escape"){this.replaceLine("");this.settle(INTERRUPTED);return;}
        if(this.pickKey){this.pickKey(key);return}
        if (!this.handleMenu(key)) keys.emit("keypress", text, key);
        this.refreshComposer();
      };
      const resize = () => {
        this.refreshComposer(true);
      };
      terminal.on("keypress", handle);
      terminal.resume();
      io.output.on("resize", resize);
      const end = () => keys.end();
      terminal.once("end", end);
      this.disconnect = () => {
        terminal.off("keypress", handle);
        terminal.off("end", end);
        io.output.off("resize", resize);
        terminal.setRawMode?.(Boolean(raw));
        terminal.pause();
        keys.destroy();
      };
    }
    this.rl.on("line", (line) => {
      if (this.waiter) {
        const done = this.waiter;
        this.waiter = undefined;
        done(line);
      } else if (this.busy && !this.asking) this.busy.send(line);
      else if (!this.io.isTTY || this.collecting) this.queue.push(line);
      // Idle command/approval readers each own their own input.
    });
    this.rl.on("close", () => {
      this.ended = true;
      this.settle(null);
    });
    this.rl.on("SIGINT", () => this.interrupt());
    this.rl.on("history", (items: string[]) => {
      if (this.historyFile)
        try {
          writeJsonAtomic(this.historyFile, items.slice(0, 200));
        } catch {
          /* History is a convenience. */
        }
    });
    this.gate.open = false;
  }

  private mention() {
    if (!this.tickets || !this.composer || this.composer.choices || this.rl.line.startsWith("/")) return;
    const before = this.rl.line.slice(0, this.rl.cursor);
    const match = /(?:^|[\s(])@([\p{L}\p{N}_-]*)$/u.exec(before);
    if (!match) return;
    const query = match[1]!;
    const tail = /^[\p{L}\p{N}_-]*/u.exec(this.rl.line.slice(this.rl.cursor))![0];
    return {query, start:this.rl.cursor - query.length - 1, end:this.rl.cursor + tail.length};
  }

  private matches(mention = this.mention()): [string, string][] {
    if (this.dismissed) return [];
    if (mention && this.tickets) {
      const query = mention.query.toLowerCase();
      return this.tickets().filter(({id,title}) => id.includes(query) || title.toLowerCase().includes(query))
        .sort((a,b) => Number(b.id === query) - Number(a.id === query) || Number(b.id.slice(5)) - Number(a.id.slice(5)))
        .map(({id,title}) => ["@" + id, title.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")]);
    }
    if (!/^\/[^\s]*$/.test(this.rl.line)) return [];
    return this.commands.map(([signature, description]): [string, string] => [signature.split(" ")[0]!, description])
      .filter(([name]) => name.startsWith(this.rl.line));
  }

  private commitPrompt(showMessage = true): void {
    if (!this.composer) return;
    if(this.dock){
      if(showMessage && this.rl.line && !this.composer.choices && !this.busy) {
        this.dock.write((this.io.color?"\x1b[7m You \x1b[27m  ":"You › ")+this.rl.line+"\n");
      }
      return;
    }
    this.composer = undefined;
    const mark = this.io.color ? "\x1b[7m You \x1b[27m  " : "You › ";
    this.rl.setPrompt(showMessage && this.rl.line ? mark : "");
    this.rl.prompt(true);
  }

  private handleMenu(key: Key): boolean {
    if (!this.composer) return false;
    const approvalPanel = this.busy && this.approval && !this.approval.question && !this.approval.command;
    if((!this.composer.choices || approvalPanel) && key.name==="tab" && key.shift && this.onCycleMode){
      this.onCycleMode();return true;
    }
    if(this.composer.choices){
      if (this.approval && (key.name === "pageup" || key.name === "pagedown")) {
        this.approval.page = Math.max(0, (this.dock?.approvalPage ?? this.approval.page) + (key.name === "pageup" ? -1 : 1));
        return true;
      }
      if (this.approval) {
        const count = this.composer.choices.length;
        const denying = this.selected === count - 1;
        if (key.name === "escape") {
          if(this.approval.command){this.approval.command=false;this.replaceLine("");}
          else this.settle(INTERRUPTED);
          return true;
        }
        if (key.ctrl && (key.name === "c" || key.name === "d")) return false;
        const question = this.approval.question;
        if (question) {
          const typing = question.custom && this.selected === count - 1;
          if (key.name === "return" || key.name === "enter") {
            const answer = typing ? this.rl.line.trim() : this.composer.choices[this.selected];
            if (answer && Buffer.byteLength(answer) <= 4000) this.settle(answer);
          } else if (key.name === "up" || key.name === "down") {
            this.selected = (this.selected + (key.name === "down" ? 1 : -1) + count) % count;
          } else if (typing) return false;
          else if (/^[1-9]$/.test(key.sequence ?? "") && Number(key.sequence) <= count) this.selected = Number(key.sequence) - 1;
          else if(question.ticket && key.sequence && !key.ctrl && !key.meta && key.sequence.length===1) {
            this.selected=count-1;
            return false;
          }
          return true;
        }
        if (this.approval.command) {
          if (key.name === "return" || key.name === "enter") {
            if (["/board", "/ui"].includes(this.rl.line.trim()) || /^\/worker(?:\s|$)/.test(this.rl.line.trim())) this.settle(this.rl.line.trim());
            else { this.replaceLine(""); this.approval.command = false; }
            return true;
          }
          return false;
        }
        if (!denying && key.sequence === "/") {
          this.replaceLine("/");
          this.approval.command = true;
          return true;
        }
        if (key.name === "return" || key.name === "enter") {
          const value = this.rl.line.trim();
          if (denying && Buffer.byteLength(value) > 2048) return true;
          // A draft is separate from this answer. Only the focused choice may be submitted.
          this.settle(denying ? ("n " + value).trim() : String(this.selected + 1));
          return true;
        }
        if (key.name === "up" || key.name === "down") {
          this.selected = (this.selected + (key.name === "down" ? 1 : -1) + count) % count;
          return true;
        }
        if (denying) return false;
        const shortcut = key.sequence ?? "";
        if (/^[1-9]$/.test(shortcut) && Number(shortcut) <= count) this.selected = Number(shortcut) - 1;
        else if (shortcut === "n") this.selected = count - 1;
        else if (shortcut === "y") this.selected = 0;
        else if (shortcut === "a" && count === 3) this.selected = 1;
        return true;
      }
      if(key.name==="up" || key.name==="down"){
        const n=this.composer.choices.length;
        this.selected=this.selected<0?(key.name==="down"?0:n-1):(this.selected+(key.name==="down"?1:-1)+n)%n;
        this.replaceLine(String(this.selected+1));return true;
      }
      if(key.name==="escape"){this.settle(INTERRUPTED);return true;}
      return false;
    }
    const mention = this.mention();
    const matches = this.matches(mention);
    this.selected = Math.min(this.selected, Math.max(0,matches.length - 1));
    if (matches.length && (key.name === "up" || key.name === "down")) {
      this.selected = (this.selected + (key.name === "down" ? 1 : -1) + matches.length) % matches.length;
      return true;
    }
    if (key.name === "escape") {
      if (matches.length || (mention && !this.dismissed)) this.dismissed = true;
      else if (this.composer.expanded) this.composer.expanded = false;
      else if (this.busy && !this.asking) this.onInterrupt?.();
      return true;
    }
    const enter = key.name === "return" || key.name === "enter";
    if (matches.length && (key.name === "tab" || enter)) {
      const name = matches[this.selected]![0];
      if (mention) {
        const suffix = this.rl.line.slice(mention.end);
        const space = !suffix || /^[\p{L}\p{N}]/u.test(suffix) ? " " : "";
        const prefix = this.rl.line.slice(0,mention.start) + name + space;
        this.replaceLine(prefix + suffix, prefix.length + Number(suffix.startsWith(" ")));
        this.selected = 0;
        this.dismissed = true;
        return true;
      }
      if (this.rl.line !== name) this.replaceLine(name);
      this.selected = 0;
      this.dismissed = true;
      if (!enter) return true;
    }
    if (key.name === "return" || key.name === "enter" || (key.ctrl && (key.name === "d" || key.name === "c") && !this.rl.line)) this.commitPrompt();
    this.selected = 0;
    this.dismissed = false;
    return false;
  }

  async choose(options:readonly string[],initial:number,table?:{heading:string;cycle:(index:number)=>Promise<string>;hint:(index:number)=>string;alternate:(index:number)=>boolean;canCycle:(index:number)=>boolean}):Promise<number|undefined>{
    if (!this.interactiveKeys) {
      if (!this.io.isTTY) return undefined;
      options.forEach((option, index) => this.io.output.write(`  ${index + 1}. ${option}\n`));
      while (true) {
        const line = await this.ask("Number · Enter for selected · q to cancel › ");
        if (typeof line !== "string" || line.trim() === "q") return -1;
        if (!line.trim()) return initial;
        const index = Number(line) - 1;
        if (Number.isInteger(index) && index >= 0 && index < options.length) return index;
      }
    }
    if(this.ended)return -1;
    this.dock?.release();
    const visible=Math.min(options.length,Math.max(1,((this.io.output as NodeJS.WriteStream).rows ?? 24)-5));
    const rows=visible+1+(table?1:0);
    let changing=false;
    let feedback="";
    let selected=initial;
    const draw=()=>{
      const width=Math.max(20,((this.io.output as NodeJS.WriteStream).columns??80)-2);
      const offset=Math.max(0,selected-visible+1);
      const lines=options.slice(offset,offset+visible).map((option,position)=>{
        const index=offset+position;
        const line=((index===selected?"› ":"  ")+(table?"":(index+1)+". ")+option).slice(0,width);
        return index===selected && this.io.color?"\x1b[36m"+line+"\x1b[0m":line;
      });
      if(table)lines.unshift(("  "+table.heading).slice(0,width));
      const hint=feedback || table?.hint(selected) || "↑↓ choose · Enter select · Esc back";
      this.io.output.write(lines.join("\x1b[K\n")+"\x1b[K\n"+hint.slice(0,width)+"\x1b[K");
    };
    this.asking=true;
    try {
      const waiting=this.next();
      const redraw=()=>{this.io.output.write("\r\x1b["+String(rows-1)+"A");draw();};
      this.pickKey=key=>{
        if(changing)return;
        if(table && key.name==="d" && table.alternate(selected)){this.settle(String(selected));return;}
        if(table && key.name==="tab" && table.canCycle(selected)){
          changing=true;
          void table.cycle(selected).then(message=>{feedback=message;},error=>{feedback=error instanceof Error?error.message:"Could not change approvals.";})
            .finally(()=>{changing=false;if(this.pickKey)redraw();});
          return;
        }
        if(key.name==="escape" || key.name==="q" || (key.ctrl && key.name==="c"))this.settle(INTERRUPTED);
        else if(key.name==="return" || key.name==="enter")this.settle(String(selected));
        else if(key.name==="up" || key.name==="down"){
          feedback="";
          selected=(selected+(key.name==="up"?-1:1)+options.length)%options.length;
          this.io.output.write("\r\x1b["+String(rows-1)+"A");draw();
        }else if(/^[1-9]$/.test(key.sequence??"") && Number(key.sequence)<=options.length){selected=Number(key.sequence)-1;redraw();this.settle(String(selected));}
      };
      draw();
      const answer=await waiting;
      return typeof answer==="string"?Number(answer):-1;
    }finally{
      // Take the key hint away so a finished menu does not look as if it still waits.
      this.pickKey=undefined;this.asking=false;this.io.output.write("\r\x1b[K");
    }
  }

  private replaceLine(line:string,cursor=line.length){
    this.rl.write(null,{ctrl:true,name:"e"});this.rl.write(null,{ctrl:true,name:"u"});
    if(line)this.rl.write(line);
    for(const _ of line.slice(cursor))this.rl.write(null,{name:"left"});
  }

  startBusy(status:string,send:(line:string)=>void){
    if(!this.dock)return;
    this.busy={status,send};
    this.composer={status,prompt:"› "};this.gate.open=false;this.refreshComposer();
  }

  endBusy(){this.busy=undefined;this.composer=undefined;}

  updateStatus(status: string, approvalStatus?: string): void {
    if (this.busy) this.busy.status = status;
    if (this.approval) {
      if (this.approval.question || !approvalStatus) return;
      status = approvalStatus;
    }
    if (!this.composer || this.composer.status === status) return;
    this.composer.status = status;
    this.refreshComposer();
  }

  private refreshComposer(force = false): void {
    if (!this.composer) return;
    const style = makeStyle(this.io.color);
    const width = Math.max(3, (this.gate.columns || 80) - 1);
    const mention = this.composer.choices ? undefined : this.mention();
    const matches = this.composer.choices ? [] : this.matches(mention);
    const limit = Math.max(1, Math.min(5, (this.gate.rows || 24) - 7));
    const offset = Math.max(0, this.selected - limit + 1);
    const fit = (line: string) => line.length <= width ? line : line.slice(0, width - 1) + "…";
    const rows = matches.slice(offset, offset + limit).map(([name, description], i) => {
      const current = offset + i === this.selected;
      const row = fit((current ? "› " : "  ") + name.padEnd(12) + "  " + description);
      return current ? style.cyan(row) : style.dim(row);
    });
    if (mention && !matches.length && !this.dismissed) rows.push(style.dim("No matching tickets"));
    if(this.composer.expanded && !matches.length && !mention){
      const lines=this.composer.details ?? [];
      for(const line of lines.slice(-limit))rows.push(style.dim(fit("  "+line.replace(/\x1b\[[0-9;]*m/g,""))));
      if(lines.length>limit)rows.unshift(style.dim("  /activity for all "+lines.length+" lines"));
    }
    const hint = this.approval && !this.approval.question && !this.approval.command && this.composer.choices && this.selected === this.composer.choices.length - 1 && Buffer.byteLength(this.rl.line.trim()) > 2048
      ? "Shorten the reason to 2,048 bytes to confirm" : matches.length && mention ? "↑↓ choose ticket · Tab or Enter insert · Esc close" : matches.length ? "↑↓ choose · Tab fill · Esc close" : this.composer.status;
    if(this.composer.choices && !this.approval){
      const choice=Number(this.rl.line)-1;
      for(const [i,label] of this.composer.choices.entries()){
        const text=fit((choice===i?"› ":"  ")+(i+1)+". "+label);
        rows.push(choice===i?style.cyan(text):text);
      }
    }
    if(this.dock){
      // Reserve one empty row between live activity and the composer.
      if(this.busy && !this.approval)rows.unshift("");
      const footer=fit(hint);
      const split=footer.indexOf(" · ");
      const mode=split<0?footer:footer.slice(0,split);
      const tone=mode===approvalLabels["bypass-approvals"]?style.red:mode===approvalLabels["auto-approve"]?style.yellow:style.cyan;
      const panel = this.approval && this.composer.choices ? {
        ...this.approval, selected: this.selected, choices: this.composer.choices, answer: this.rl.line, cursor: this.rl.cursor,
      } : undefined;
      this.dock.draw(panel ? "› " : this.composer.prompt, panel?.draft ?? this.rl.line,
        panel?.draftCursor ?? this.rl.cursor, tone(mode)+(split<0?"":style.dim(footer.slice(split))), rows, force, panel);
    }else{
      this.rl.setPrompt([style.dim("─".repeat(width)),...rows,style.dim(fit(hint)),this.composer.prompt].join("\n"));
      this.rl.prompt(true);
    }
  }

  /** Ctrl-C from the terminal, or a signal sent to the process. */
  interrupt(): void {
    if (this.asking) {
      const reader = this.secret?.reader ?? this.rl;
      if (reader.line) {
        // Clear what was typed and stay at the prompt.
        reader.write(null, { ctrl: true, name: "u" });
        return;
      }
      if(!this.dock || !this.composer)this.io.output.write("\n");
      this.settle(INTERRUPTED);
    } else this.onInterrupt?.();
  }

  /** Give an idle prompt back to the caller so it can show a worker decision. */
  wakeIdle(): boolean {
    if (!this.waiter || this.rl.line) return false;
    this.commitPrompt(false);
    if (this.io.isTTY && !this.dock) this.io.output.write("\r\x1b[2K");
    this.settle(INTERRUPTED);
    return true;
  }

  savedTicketAnswer?:string;
  get answerDraft() { return this.rl.line; }

  withdrawApproval(): void {
    this.settle(INTERRUPTED);
  }

  answerApproval(line: string): boolean {
    if (!this.waiter) return false;
    if (this.io.isTTY && this.rl.line) this.rl.write(null,{ctrl:true,name:"u"});
    this.settle(line);
    return true;
  }

  private settle(value: Line): void {
    if (!this.waiter) return;
    const done = this.waiter;
    this.waiter = undefined;
    done(value);
  }

  private next(): Promise<Line> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  /** The next line if it arrives within `ms`, which is how a pasted block shows up. */
  private nextWithin(ms: number): Promise<Line | undefined> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.ended) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiter = (line: Line): void => {
        clearTimeout(timer);
        resolve(line);
      };
      const timer = setTimeout(() => {
        if (this.waiter === waiter) this.waiter = undefined;
        resolve(undefined);
      }, ms);
      this.waiter = waiter;
    });
  }

  private showPrompt(prompt: string): void {
    if (!this.io.isTTY) {
      if (!this.ended || this.queue.length) this.io.output.write(prompt);
    } else if (!this.ended) {
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    }
  }

  /**
   * Show a prompt and wait for a line. `multiline` joins a pasted block into one message
   * and lets a trailing backslash continue on the next line.
   */
  async ask(prompt: string, options: { initial?: string; multiline?: boolean; continuation?: string; secret?: boolean; approval?: Pick<ApprovalPanel, "title" | "path" | "details" | "diff" | "numbered" | "question">; status?: string;details?:readonly string[]; choices?:readonly string[] } = {}): Promise<Line> {
    this.asking = true;
    this.collecting = Boolean(options.multiline);
    const restore=(this.busy || options.approval) && !options.multiline ? {line:this.rl.line,cursor:this.rl.cursor} : undefined;
    if (options.approval && restore) this.approval = { ...options.approval, page: 0, draft: restore.line, draftCursor: restore.cursor };
    if(restore)this.replaceLine("");
    if(!options.status){this.composer=undefined;this.dock?.release();}
    this.gate.open = !options.secret && !(this.dock && options.status);
    try {
      if (options.secret) {
        // A temporary reader has no output or history. Its undo and Ctrl+Y buffers
        // are discarded too. Node 24 makes historySize read-only after creation.
        if (this.io.isTTY) {
          const input = new PassThrough();
          const reader = createInterface({ input, terminal: true, historySize: 0 });
          this.secret = { input, reader };
          reader.on("line", line => this.settle(line));
          reader.on("SIGINT", () => this.interrupt());
          reader.on("close", () => this.settle(null));
        }
        this.io.output.write(prompt);
      } else if (this.interactiveKeys && options.status) {
        this.composer = { details:options.details,status: options.status, prompt,choices:options.choices };
        this.selected = options.approval?.question?.recommended ?? (options.choices && !options.approval ? -1 : 0);
        if(options.approval?.question?.ticket && options.initial && options.choices)this.selected=options.choices.length-1;
        this.dismissed = false;
        this.refreshComposer(true);
      } else this.showPrompt(prompt);
      if(options.initial!==undefined){
        this.cancelField=!options.approval?.question?.ticket;
        if(this.interactiveKeys)this.replaceLine(options.initial);
      }
      const first = await this.next();
      if (typeof first !== "string" || !options.multiline) return first;
      let text = first;
      for (;;) {
        if (text.endsWith("\\")) {
          text = text.slice(0, -1) + "\n";
          if(this.composer){this.composer.prompt=options.continuation ?? "  ";this.refreshComposer();}
          else this.showPrompt(options.continuation ?? "  ");
          const rest = await this.next();
          if (typeof rest !== "string") return text;
          text += rest;
          continue;
        }
        if (!this.io.isTTY) return text;
        // Lines that arrive together were pasted together.
        const more = await this.nextWithin(25);
        if (typeof more !== "string") return text;
        text += "\n" + more;
      }
    } finally {
      this.cancelField=false;
      this.savedTicketAnswer=this.approval?.question?.ticket ? this.rl.line : undefined;
      this.approval = undefined;
      this.composer = undefined;
      this.asking = false;
      this.collecting = false;
      this.gate.open = false;
      if(restore)this.replaceLine(restore.line,restore.cursor);
      if(this.busy){this.composer={status:this.busy.status,prompt:"› "};this.refreshComposer();}
      else if (options.approval && restore) this.dock?.draw("› ", restore.line, restore.cursor, "", []);
      if (options.secret) {
        this.secret?.reader.close();
        this.secret?.input.destroy();
        this.secret = undefined;
        this.io.output.write("\n");
      }
    }
  }

  close(): void {
    this.gate.open = false;
    this.dock?.release();
    this.rl.close();
    this.disconnect?.();
  }
}
