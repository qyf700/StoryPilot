import { useEffect, useState, type ReactNode } from 'react';
import { request } from './save-queue.ts';

type Shot = { revision:{id:string;title:string;action:string;dialogue:string;lines?:{id:string;text:string}[];quote?:string}; id:string };
type Episode = {id:string;episodeRevisionId:string; script:{text:string}; order:string[]; shots:Record<string,Shot>;
  assets:Record<string,{id:string;category:string;name:string;description:string}>; tasks:{id:string;kind:string;state:string;error?:string}[] };
const sections = ['素材','剧本','分镜','角色场景','任务'] as const;
export function ProductionSidebar({path,children,onShot,onEdit,onSaved,canSave}:{path:string;children:ReactNode;onShot:(id:string)=>void;onEdit:()=>void;onSaved:()=>Promise<void>;canSave:boolean}) {
  const [tab,setTab] = useState<typeof sections[number]>('素材');
  const [episode,setEpisode] = useState<Episode|null>(null);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [editor,setEditor]=useState<{url:string;label:string;text:string;revision:string;payload:(value:string)=>object}|null>(null);
  function edit(url:string,label:string,text:string,payload:(value:string)=>object){
    if(!episode)return;setEditor({url,label,text,revision:episode.episodeRevisionId,payload});setNotice('');setError('');
  }
  async function save(){
    if(!editor||busy||!canSave)return;setBusy(true);setError('');
    try{
      const data=await request<Episode>(editor.url,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...editor.payload(editor.text),baseEpisodeRevisionId:editor.revision})});
      setEpisode(data);setEditor(null);setNotice('制作修改已保存，可核对受影响的镜头。');await onSaved();
    }catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  const [error,setError] = useState('');
  useEffect(() => {
    if (tab === '素材') return;
    let active = true, timer = 0;
    async function load() {
      try {
        const data = await request<Episode>(path);
        if (active) {setEpisode(data);setError('');}
      } catch(e) {if (active) setError((e as Error).message);}
      if (active && tab === '任务') timer = window.setTimeout(load,4000);
    }
    void load(); return () => {active=false;clearTimeout(timer);};
  },[tab,path]);
  return <div className="workspace-side"><nav aria-label="制作资料">{sections.map(name=>
    <button aria-pressed={name===tab} key={name} disabled={busy || Boolean(editor)} onClick={()=>{setTab(name);setNotice('');}}>{name}</button>)}</nav>
    {tab==='素材' ? children : <>{error && <p role="alert">{error}</p>}
      {editor && <form onSubmit={e=>{e.preventDefault();void save();}}><label>{editor.label}<textarea required value={editor.text}
        onChange={e=>setEditor({...editor,text:e.target.value})}/></label><button disabled={busy||!canSave}>保存修改</button>
        <button type="button" disabled={busy} onClick={()=>setEditor(null)}>取消</button></form>}
      {notice && <p role="status">{notice}</p>}
      {tab==='剧本' && episode && <><p className="review-fields">{episode.script.text}</p>
        <button disabled={!!editor} onClick={()=>edit(path+'/script-versions','编辑剧本',episode.script.text,text=>({text}))}>编辑剧本</button></>}
      {tab==='分镜' && episode?.order.map((id,i)=><div key={id}><button onClick={()=>onShot(id)}>{i+1} · {episode.shots[id].revision.title}</button>
        {(episode.shots[id].revision.lines?.length ? episode.shots[id].revision.lines : [{id:'',text:episode.shots[id].revision.dialogue}]).map((line,j)=>
          <button key={line.id} disabled={!!editor} onClick={()=>edit(path+'/shot-edits','修改对白',line.text,text=>({operations:[{op:'update',
            shotId:id,fields:line.id?{lines:episode.shots[id].revision.lines!.map(l=>l.id===line.id?{...l,text}:l)}:{dialogue:text}}]}))}>编辑对白 {j+1}</button>)}</div>)}
      {tab==='角色场景' && Object.values(episode?.assets ?? {}).map(item=><p key={item.id}><b>{item.name}</b> {item.description} <button disabled={!!editor} onClick={()=>edit(path.split('/episodes/')[0]+'/assets/'+item.id+'/description',
          '编辑素材说明',item.description,description=>({episodeId:episode!.id,description}))}>编辑说明</button></p>)}
      {tab==='任务' && episode?.tasks.map(item=><p key={item.id}>{item.kind} · {item.state} {item.error}</p>)}
      <button onClick={onEdit}>打开制作详情</button></>}
  </div>;
}
