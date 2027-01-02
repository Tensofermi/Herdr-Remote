export type Artifact={name:string;path?:string;html?:string;image?:string};
export const isHtml=(name:string)=>/\.html?$/i.test(name);

// Resolution is only for display. The native client and server independently
// restrict ownership, project root, type and byte count on every explicit read.
export function resolveOutput(raw:string,cwd?:string|null){
  if(!raw||raw.length>4096)return;
  let path=raw.trim().replace(/^file:\/\/(?=\/)/i,'');
  try { path=decodeURIComponent(path); } catch { return; }
  if(!/\.(png|jpe?g|gif|webp|html?|pdf|txt|md|markdown)$/i.test(path)||/[\\?#:\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(path))return;
  if(!path.startsWith('/')&&!path.startsWith('~/')){
    if(!cwd?.startsWith('/'))return;
    path=cwd.replace(/\/$/,'')+'/'+path.replace(/^\.\//,'');
  }
  // An absolute home path may have several components. The SSH host
  // enforces the exact home, upload name or current AGY session ID.
  const parts=path.split('/').slice(1);
  const hidden=parts.findIndex(p=>p.startsWith('.'));
  if(hidden>=0){
    const relative=parts.slice(hidden).join('/');
    if(!/^(?:\.(?:herdr-uploads|claudedeck-images)\/[^/.][^/]*|\.gemini\/antigravity-cli\/brain\/[a-f\d-]{36}\/scratch\/[^/.][^/]*)$/i.test(relative))return;
  }
  if(parts.some(p=>!p))return;
  return path;
}

export function outputs(text:string,cwd?:string|null){
  if(/^\s*(?:<!doctype html>\s*)?<html[\s>]/i.test(text)&&/<\/html>\s*$/i.test(text)){
    return [{name:'页面.html',html:text}];
  }
  const list:Artifact[]=[];
  const paths=new Set<string>();
  let fence='',html:string[]|undefined,blocks=0;
  for(const line of text.split(/\r?\n/)){
    if(list.length===8)break;
    const mark=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if(fence){
      if(mark&&mark[1].startsWith(fence)&&!mark[2].trim()){
        if(html?.length)list.push({name:'片段 '+(++blocks)+'.html',html:html.join('\n')});
        html=undefined;fence='';
      }else html?.push(line);
      continue;
    }
    if(mark){
      fence=mark[1];
      if(/^html?\b/i.test(mark[2].trim()))html=[];
      continue;
    }
    for(const image of line.matchAll(/!\[[^\]\n]*\]\((data:image\/(jpeg|png|gif|webp);base64,[a-zA-Z0-9+/]+={0,2})\)/g)){
      const data=image[1].slice(image[1].indexOf(',')+1);
      const bytes=data.length/4*3-(data.endsWith('==')?2:data.endsWith('=')?1:0);
      if(!paths.has(image[1])&&data.length%4===0&&bytes<=8*1024*1024){
        paths.add(image[1]);
        list.push({name:'内嵌图片 '+(list.length+1)+'.'+image[2],image:image[1]});
        if(list.length===8)return list;
      }
    }
    // Consume entire links and code spans first. Never reinterpret part of an
    // HTTP URL as a local file. Space-containing names may be quoted.
    const refs=/\]\(<?([^<>\n)]{1,4096})>?\)|`([^`\n]{1,4096})`|(?:^|[\s（(，。："'])((?:file:\/\/\/|~\/|\/|\.\/)?[^\s`<>"'()，。：、；！？|*]+?\.(?:png|jpe?g|gif|webp|html?|pdf|txt|md|markdown))(?=$|[\s,.;，。：、；！？)）\]"'*>])/gi;
    for(const match of line.matchAll(refs)){
      const path=resolveOutput((match[1]||match[2]||match[3]).replace(/\s+"[^"]*"$/,''),cwd);
      if(!path||paths.has(path))continue;
      paths.add(path);
      list.push({path,name:path.split('/').pop()!});
      if(list.length===8)break;
    }
  }
  return list;
}
