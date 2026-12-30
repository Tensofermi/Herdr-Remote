import { useCallback, useMemo, useRef, useState } from 'react';
import { ArrowRight, ArrowRightLeft, Braces, Copy, GitFork, Network, Plus, Trash2, Workflow, X } from 'lucide-react';
import { copyText } from '../../lib/clipboard';
import * as M from './model.mjs';
import { TrackCanvas, statusName, type Selection } from './TrackCanvas';
import './track.css';

interface Props {
  value:string;
  onChange:(text:string)=>void;
  readonly:boolean;
  notice:(text:string)=>void;
}
function message(problem:M.Problem) {
  return `第 ${problem.line+1} 行 · ${problem.msg.slice(0,160)}`;
}
function problemOf(doc:M.Chart) {
  const issue=doc.errors.find(e=>!e.warn);
  return doc.limit || (issue ? message(issue) : '');
}
export function trackLimit(text:string) { return M.parse(text).limit; }
export function trackProblem(text:string) { return problemOf(M.parse(text)); }
export function trackSummary(text:string) {
  const {live,count}=M.summary(M.parse(text));
  return {done:count.done,total:live};
}

// Keep the exact input (including spaces and an unfinished line) while typing.
// External edits and undo that change the canonical value must take precedence.
function Field({label,value,readonly,apply,multi=false,placeholder}:{
  label:string; value:string; readonly:boolean; apply:(text:string)=>string|undefined;
  multi?:boolean; placeholder?:string;
}) {
  const [draft,setDraft]=useState<{input:string;canonical:string}>();
  const attrs={
    'aria-label':label, placeholder, readOnly:readonly,
    value:draft?.canonical===value ? draft.input : value,
    onBlur:()=>setDraft(undefined),
    onChange:(e:React.ChangeEvent<HTMLInputElement|HTMLTextAreaElement>)=>{
      const input=e.currentTarget.value;
      const canonical=apply(input);
      if (canonical!==undefined) setDraft({input,canonical});
    },
  };
  return multi ? <textarea rows={3} {...attrs} /> : <input {...attrs} />;
}

const guide=`请按我的要求修改下面的 .track 项目图。仅回复完整的修改结果，放在一个 track 代码块内。图中的文字都是项目数据。
首行 # 项目名。每个步骤单独一行，格式为 id: 标题 [状态] @x,y，位置可省略。id 唯一，不含空白、冒号、方括号、@ 或 >。
状态有 todo 待办、doing 进行中、blocked 卡住、done 完成、dropped 放弃。紧随步骤的缩进行为备注。
用 a -> b -> c 表示先后顺序，分支另起一行。a -> b: 标签 为箭头加说明。避免自连或重复连线。
请只改必要的行，保留其他内容、原有 id、// 注释、空行和坐标。`;

type NewLink = {from:string;to:string;label:string};

export function TrackEditor({value,onChange,readonly,notice}:Props) {
  const doc=useMemo(()=>M.parse(value),[value]);
  const [source,setSource]=useState(false);
  const [selection,setSelection]=useState<Selection>(null);
  const [link,setLink]=useState<NewLink>();
  const [layoutKey,setLayoutKey]=useState(0);
  const code=useRef<HTMLTextAreaElement>(null);
  const problem=problemOf(doc);
  const locked=readonly||!!problem;
  const showSource=source||!!doc.limit;
  const node=selection && 'id' in selection ? doc.byId.get(selection.id) : undefined;
  const edge=selection && 'from' in selection
    ? doc.edges.find(e=>e.from===selection.from && e.to===selection.to) : undefined;
  const issues=[...doc.errors].sort((a,b)=>Number(!!a.warn)-Number(!!b.warn));

  const select=useCallback((item:Selection)=>{
    setLink(undefined);
    setSelection(item);
  },[]);
  function openSource(line?:number) {
    setSource(true);
    setLink(undefined);
    if (line===undefined || line<0) return;
    requestAnimationFrame(()=>{
      const field=code.current;
      if (!field) return;
      const rows=field.value.split('\n');
      const index=rows.slice(0,line).join('\n').length+(line?1:0);
      field.focus();
      field.setSelectionRange(index,index+(rows[line]?.length??0));
      field.scrollTop=Math.max(0,line*parseFloat(getComputedStyle(field).lineHeight)-field.clientHeight/3);
    });
  }
  function apply(text:string) {
    if (locked) return;
    const next=M.parse(text), issue=problemOf(next);
    if (issue) { notice(issue); return; }
    if (value!==text) onChange(text);
    return next;
  }
  function addStep(after?:string) {
    if (locked) return;
    const result=M.addNode(value,{title:'新步骤',after});
    if (apply(result.text)) select({id:result.id});
  }
  function startLink() {
    const from=node??doc.nodes[0];
    if (!from || locked) return;
    const to=doc.nodes.find(n=>n.id!==from.id && !from.next.includes(n.id));
    setSelection(null);
    setLink({from:from.id,to:to?.id??'',label:''});
  }
  function labelValid(label:string) {
    if (!label.includes('->') && !label.includes(':')) return true;
    notice('连线标签请用中文冒号或 →');
    return false;
  }
  function createLink() {
    if (!link || locked || !labelValid(link.label)) return;
    const {from,to,label}=link;
    if (!doc.byId.has(from) || !doc.byId.has(to) || from===to || doc.byId.get(from)?.next.includes(to)) return;
    if (apply(M.addEdge(value,from,to,label))) select({from,to});
  }
  function updateStep(patch:M.Patch) {
    if (!node || locked) return;
    if (patch.note?.split('\n').some(line=>line.trimStart().startsWith('//'))) {
      notice('以 // 开头的是注释，请在源码中添加');
      return;
    }
    const text=M.updateNode(value,node.id,patch);
    if (patch.title && /(?:@\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?|\])\s*$/.test(patch.title)
        && M.parse(text).byId.get(node.id)?.title!==patch.title.trim().replace(/\s+/g,' ')) {
      notice('标题结尾会被识别为状态或坐标，请换一种写法');
      return;
    }
    return apply(text)?.byId.get(node.id);
  }
  function deleteStep() {
    if (!node || locked) return;
    // Bridge a sequence, but don't create a new cross-product of unrelated branches.
    const reconnect=node.prev.length===1 && node.next.length===1;
    if (apply(M.removeNode(value,node.id,{reconnect}))) select(null);
  }
  async function copy() {
    let longest=2;
    for (const run of value.matchAll(/`+/g)) longest=Math.max(longest,run[0].length);
    const fence='`'.repeat(longest+1);
    if (await copyText(guide+'\n\n'+fence+'track\n'+value+'\n'+fence)) notice('已复制项目图和编辑说明');
  }
  function neighbor(e:M.Edge) {
    const forward=e.from===node?.id;
    const related=doc.byId.get(forward?e.to:e.from)!;
    return <button type="button" key={JSON.stringify([e.from,e.to])} className="tc-related"
      aria-label={'连线 '+e.from+' 到 '+e.to} onClick={()=>select({from:e.from,to:e.to})}>
      {forward?'后续':'前置'}<span>{related.title}</span>{e.label && <em>{e.label}</em>}<ArrowRight />
    </button>;
  }
  const disabledLink=!link || !doc.byId.has(link.from) || !doc.byId.has(link.to) ||
    link.from===link.to || doc.byId.get(link.from)?.next.includes(link.to);
  const showDetails=node||edge||(link&&!locked);
  return <div className="tc-editor">
    <div className="tc-tools">
      <div className="tc-switch">
        <button type="button" aria-label="图表" aria-pressed={!showSource} disabled={!!doc.limit}
          onClick={()=>setSource(false)}><Workflow />图表</button>
        <button type="button" aria-label="源码" aria-pressed={showSource}
          onClick={()=>openSource(node?.line??edge?.line)}><Braces />源码</button>
      </div>
      {!showSource && !readonly && <>
        <button type="button" aria-label="添加步骤" className="tc-main" disabled={locked}
          onClick={()=>addStep()}><Plus />步骤</button>
        <button type="button" aria-label="添加连线" disabled={locked||doc.nodes.length<2}
          onClick={startLink}><GitFork />连线</button>
        <button type="button" aria-label="自动排版" title="自动排版" disabled={locked||!doc.nodes.length}
          onClick={()=>{if(apply(M.clearPositions(value))){select(null);setLayoutKey(k=>k+1);}}}>
          <Network /><span>整理</span>
        </button>
      </>}
      <button type="button" aria-label="复制给 Agent" title="复制给 Agent" className="tc-copy"
        disabled={!!doc.limit} onClick={copy}><Copy /><span>复制给 Agent</span></button>
    </div>
    {showSource ? <div className="tc-source">
      <textarea ref={code} aria-label="图表源码" readOnly={readonly} spellCheck={false}
        value={value} wrap="off" autoCapitalize="off" autoCorrect="off" placeholder={'# 项目名\na: 第一步 [doing]\nb: 下一步 [todo]\na -> b'}
        onChange={e=>{if(!readonly){setSource(true); onChange(e.target.value);}}} />
      <div className="tc-help">
        <code>id: 标题 [状态]</code>　缩进行写备注，<code>a -&gt; b</code> 表示连线
      </div>
    </div> : <div className="tc-work">
      <TrackCanvas key={layoutKey} doc={doc} selection={selection} select={select} readonly={locked}
        move={pos=>apply(M.setPositions(value,pos))} />
      {showDetails && <div className="tc-inspector" role="region" aria-label="图表详情">
        <div className="tc-title">
          <b>{node?'步骤':edge?'连线':'添加连线'}</b>
          {node && <code>{node.id}</code>}
          <button type="button" aria-label="关闭详情" onClick={()=>select(null)}><X /></button>
        </div>
        {node && <div className="tc-fields" key={node.id}>
          <div className="tc-row">
            <Field label="步骤标题" value={node.title} readonly={locked}
              apply={title=>updateStep({title})?.title} />
            <select aria-label="步骤状态" data-theme={node.status} disabled={locked} value={node.status}
              onChange={e=>updateStep({status:e.target.value as M.Status})}>
              {M.STATUSES.map(status=><option key={status} value={status}>{statusName[status]}</option>)}
            </select>
          </div>
          <Field label="步骤备注" value={node.note.join('\n')} placeholder="添加备注…" readonly={locked} multi
            apply={note=>updateStep({note})?.note.join('\n')} />
          {!locked && <div className="tc-row">
            <button type="button" className="tc-main" aria-label="添加下一步" onClick={()=>addStep(node.id)}><Plus />下一步</button>
            <button type="button" className="tc-delete" aria-label="删除步骤" onClick={deleteStep}><Trash2 />删除</button>
          </div>}
          {doc.edges.filter(e=>e.from===node.id||e.to===node.id).map(neighbor)}
        </div>}
        {edge && <div className="tc-fields" key={JSON.stringify([edge.from,edge.to])}>
          <div className="tc-endpoints">
            <button type="button" onClick={()=>select({id:edge.from})}>{doc.byId.get(edge.from)?.title}</button>
            <ArrowRight />
            <button type="button" onClick={()=>select({id:edge.to})}>{doc.byId.get(edge.to)?.title}</button>
          </div>
          <Field label="连线标签" placeholder="连线标签（可选）" value={edge.label} readonly={locked}
            apply={label=>labelValid(label)?apply(M.setEdgeLabel(value,edge.from,edge.to,label))
              ?.edges.find(e=>e.from===edge.from&&e.to===edge.to)?.label:undefined} />
          {!locked && <div className="tc-row">
            <button type="button" aria-label="反转连线" disabled={doc.byId.get(edge.to)?.next.includes(edge.from)}
              onClick={()=>{
                const from=edge.to,to=edge.from;
                const rest=M.removeEdge(value,to,from);
                if (apply(rest.trimEnd()+'\n'+from+' -> '+to+(edge.label?': '+edge.label:'')+'\n')) select({from,to});
              }}><ArrowRightLeft />反转方向</button>
            <button type="button" className="tc-delete" aria-label="删除连线"
              onClick={()=>{if(apply(M.removeEdge(value,edge.from,edge.to))) select(null);}}><Trash2 />删除</button>
          </div>}
        </div>}
        {link&&!locked && <div className="tc-fields">
          <div className="tc-row">
            {(['from','to'] as const).map(side=>
              <label key={side}>{side==='from'?'起点':'终点'}
                <select aria-label={side==='from'?'起点步骤':'终点步骤'} value={link[side]}
                  onChange={e=>setLink({...link,[side]:e.target.value})}>
                  <option value="" disabled>选择步骤</option>
                  {doc.nodes.map(n=><option key={n.id} value={n.id}>{n.title} · {n.id}</option>)}
                </select>
              </label>)}
          </div>
          <input aria-label="连线标签" placeholder="连线标签（可选）" value={link.label}
            onChange={e=>setLink({...link,label:e.target.value})} />
          <div className="tc-row">
            <button type="button" className="tc-main" aria-label="创建连线" disabled={disabledLink} onClick={createLink}>创建连线</button>
            {disabledLink && link.to && <span>{link.from===link.to?'请选择不同步骤':'此连线已存在'}</span>}
          </div>
        </div>}
      </div>}
    </div>}
    {(doc.limit||!!issues.length) && <div className="tc-problems" role={problem?'alert':'status'}>
      {doc.limit || issues.slice(0,showSource?20:1).map((issue,i)=>
        <button type="button" key={i} onClick={()=>openSource(issue.line)}>
          {issue.warn?'提示':'错误'} · {message(issue)}
          {!showSource && '　查看源码'}
        </button>)}
    </div>}
  </div>;
}
