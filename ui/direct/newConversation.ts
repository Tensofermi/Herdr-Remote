import type { Pane } from './agentStatus';

// A single assistant process may host many threads. A session disappearing
// isn't an invitation to re-use a draft addressed to the previous session.
type Known = { process:string; session:string; fresh:boolean };
type Reset = {
  panel:string; agent:string; process:string; previous?:string|null;
  nonce:string; started:number; phase:'requested'|'first'|'sent';
};
export const isNewCommand=(p:Pane,text:string,enter:boolean)=>
  enter && text.trim()==='/new' && ['codex','agy','claude'].includes(p.agent || '');

export class ConversationChanges {
  private known=new Map<string,Known>();
  private reset?:Reset;
  private serial=0;

  cancel() { this.reset=undefined; }
  canDraft(panel:string,process?:string|null) {
    return !!process&&this.known.get(panel)?.process===process&&this.reset?.panel!==panel;
  }

  // Only called on a successful targeted send, never for terminal keystrokes.
  sent(panel:string,p:Pane,gen:number) {
    if (p.firstPrompt) {
      if (this.reset?.nonce===p.firstPrompt) this.reset.phase='sent';
      return;
    }
    if (!p.agent || !p.processBinding) return;
    this.reset={panel,agent:p.agent,process:p.processBinding,previous:p.sessionId,
      nonce:gen+'-'+(++this.serial),started:Date.now(),phase:'requested'};
  }

  reconcile(rows:Pane[],keyOf:(p:Pane)=>string) {
    const next=new Map<string,Known>();
    const panes=rows.map(row=>{
      const p={...row};
      delete p.firstPrompt;
      delete p.fresh;
      delete p.previousConfirmed;
      const key=keyOf(p);
      const known=this.known.get(key);
      if (known) next.set(key,known);
      const proc=p.processBinding;
      const prior=known && proc===known.process ? known : undefined;
      const pending=this.reset?.panel===key ? this.reset : undefined;
      if (pending && (p.agent!==pending.agent || (proc && proc!==pending.process))) this.cancel();
      const same=pending && pending===this.reset;
      const ready=(!p.launchState || p.launchState==='ready') && !p.identityReason;
      const lock=(identityReason:string)=>({...p,binding:undefined,can_close:false,identityReason});
      if (!p.agent || !p.binding || !proc) {
        if (same && pending.phase==='first') this.cancel();
        return p;
      }
      if (p.sessionId && p.binding!==proc) {
        const fresh=!!prior && (p.sessionId!==prior.session || prior.fresh);
        next.set(key,{process:proc,session:p.sessionId,fresh});
        if (same) {
          if (p.sessionId===pending.previous) {
            if (pending.phase==='first') pending.phase='sent';
            if (Date.now()-pending.started<12000) return lock('正在等待新对话');
            return {...lock('助手仍在原对话'),previousConfirmed:true};
          }
          this.cancel();
        }
        return fresh ? {...p,fresh:true} : p;
      }
      if (p.binding!==proc) return p;
      if (same && pending.phase==='requested' && Date.now()-pending.started>=12000) {
        return lock('未能确认新对话');
      }
      if (same && pending.phase!=='sent' && ready && !p.sessionId &&
          ['idle','done'].includes(p.agent_status || '') &&
          Date.now()>=pending.started) {
        pending.phase='first';
        return {...p,firstPrompt:pending.nonce,fresh:true,can_close:false};
      }
      if (same && pending.phase==='first') this.cancel();
      if (prior || same) return lock(same && pending.phase==='sent' ?
        '首条消息已发送，正在核对新对话' : '会话 ID 暂未确认');
      return p;
    });
    if (this.reset && !rows.some(p=>keyOf(p)===this.reset!.panel)) this.cancel();
    this.known=next;
    return panes;
  }
}
