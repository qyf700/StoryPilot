import type { FormEvent, ReactNode } from 'react';
import { RATE, clamp, duration, type Command, type Selection, type Span, type Timeline, type Workspace } from './editor-state.ts';

type Props = { draft: Timeline; spans: Span[]; workspace: Workspace; selection: Selection | null;
  edit: (commands: Command[], selection?: Selection) => void; listening: string | null;
  listen: (id: string, source: string, start: number, length: number, gain: number) => void };
const ms = (sample: number) => Math.round(sample / (RATE / 1000) * 1000) / 1000;
const samples = (value: number) => Math.round(value * RATE / 1000);
function numeric(name: string, label: string, value: number, step: number = 1, max?: number) {
  return <label>{label}<input name={name} type="number" min={0} max={max} step={step} defaultValue={value} required/></label>;
}
function form(submit: (fields: FormData) => void, children: ReactNode, key: string) {
  return <form key={key} onSubmit={(event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submit(new FormData(event.currentTarget));
  }}>{children}<button type="submit" className="primary">应用编辑</button></form>;
}
const number = (data: FormData, name: string) => Number(data.get(name));

export function Inspector({ draft, spans, workspace, selection, edit, listening, listen }: Props) {
  if (selection?.track === 'clip') {
    const span = spans.find(item => item.clip.clipId === selection.id);
    if (span) {
      const { clip, index } = span;
      const maximum = workspace.catalog[clip.videoVersionId] ?? clip.sourceOutFrame;
      return <>
        <h3>{workspace.shotTitles[clip.shotRevisionId] ?? '视频片段'}</h3>
        {form(fields => edit([{ type: 'trimClip', clipId: clip.clipId,
          sourceInFrame: number(fields, 'sourceIn'), sourceOutFrame: number(fields, 'sourceOut') }]), <>
          <div className="form-pair">{numeric('sourceIn', '源入点（帧）', clip.sourceInFrame, 1, maximum - 1)}
            {numeric('sourceOut', '源出点（帧）', clip.sourceOutFrame, 1, maximum)}</div>
        </>, JSON.stringify(clip))}
        <div className="row">
          <button disabled={index === 0} onClick={() => edit([{ type: 'moveClip', clipId: clip.clipId, index: index - 1 }])}>向前移</button>
          <button disabled={index === spans.length - 1} onClick={() => edit([{ type: 'moveClip', clipId: clip.clipId, index: index + 1 }])}>向后移</button>
        </div>
        {index > 0 && <label>前方切点转场<select value={clip.incomingTransition ?? 'cut'} onChange={event => {
          const { incomingTransition: _incomingTransition, ...current } = clip;
          edit([{ type: 'replaceClip', clip: event.target.value === 'fade-black' ? { ...current, incomingTransition: 'fade-black' } : current }], selection);
        }}><option value="cut">直接切换</option><option value="fade-black">淡黑后切入</option></select></label>}
        <label>替换视频<select aria-label="替换视频" value="" onChange={event => {
          const selected = workspace.videos.find(item => item.id === event.target.value);
          if (!selected) return;
          const inFrame = Math.min(clip.sourceInFrame, Math.max(0, selected.frames - duration(clip)));
          const outFrame = Math.min(selected.frames, inFrame + duration(clip));
          if (inFrame !== clip.sourceInFrame || outFrame !== clip.sourceOutFrame) {
            if (!window.confirm('新素材短于原出点，使用第 ' + inFrame + ' 至 ' + outFrame + ' 帧？')) return;
          }
          edit([{ type: 'replaceClip', clip: { ...clip, videoVersionId: selected.id, shotRevisionId: selected.shotRevisionId,
            sourceInFrame: inFrame, sourceOutFrame: outFrame } }]);
        }}><option value="">选择已上传或生成的视频</option>
          {workspace.videos.filter(item => item.id !== clip.videoVersionId).map(item =>
            <option value={item.id} key={item.id}>{item.title} · {item.id.slice(0, 8)}</option>)}</select></label>
        <p className="muted">源视频 {clip.videoVersionId.slice(0, 8)} · {duration(clip)} 帧</p>
      </>;
    }
  } else if (selection?.track === 'dialogue') {
    const line = draft.dialogue.find(item => item.itemId === selection.id);
    if (line) return <>
      <h3>对白</h3>
      {line.lineId && <p>{workspace.lineText[line.lineId] ?? ''}</p>}
      <button onClick={() => listen(line.itemId, line.audioVersionId, line.sourceInSamples / RATE,
        line.trimSamples / RATE, line.gain)}>{listening === line.itemId ? '停止试听' : '试听对白'}</button>
      {form(fields => edit([
        { type: 'moveDialogue', itemId: line.itemId, offsetSamples: samples(number(fields, 'offset')) },
        { type: 'setGain', track: 'dialogue', itemId: line.itemId, gain: number(fields, 'gain') }
      ]), <div className="form-pair">{numeric('offset', '片段内偏移（ms）', ms(line.offsetSamples), 0.001)}
        {numeric('gain', '音量（%）', line.gain, 1, 200)}</div>, JSON.stringify(line))}
    </>;
  } else if (selection?.track === 'cue') {
    const cue = draft.cues.find(item => item.cueId === selection.id);
    if (cue) return <>
      <h3>字幕</h3>
      {form(fields => edit([{ type: 'setCue', cueId: cue.cueId, cue: { ...cue,
        startMs: number(fields, 'start'), endMs: number(fields, 'end'), text: String(fields.get('text')).trim(), styleId: String(fields.get('style')) } }]), <>
        <label>字幕样式<select name="style" defaultValue={cue.styleId}>
          <option value="default">白字描边</option>
          <option value="highlight">醒目黄字</option>
          <option value="boxed">黑底白字</option>
          <option value="top">顶部白字</option>
        </select></label>
        <label>字幕文字<textarea name="text" defaultValue={cue.text} maxLength={500} required rows={3}/></label>
        <div className="form-pair">{numeric('start', '片段内起点（ms）', cue.startMs)}
          {numeric('end', '片段内终点（ms）', cue.endMs)}</div>
      </>, JSON.stringify(cue))}
      {cue.lineId && <p className="muted">关联对白 {workspace.lineText[cue.lineId] ?? cue.lineId.slice(0, 8)}</p>}
    </>;
  } else if (selection?.track === 'music') {
    const item = draft.music.find(row => row.itemId === selection.id);
    if (item) return <>
      <h3>配乐</h3>
      <button onClick={() => listen(item.itemId, item.audioVersionId, item.sourceInSamples / RATE,
        clamp(item.durationSamples / RATE, 0.05, 5), item.gain)}>
        {listening === item.itemId ? '停止试听' : '试听配乐'}</button>
      {form(fields => edit([{ type: 'setMusic', itemId: item.itemId, music: { ...item,
        startSamples: samples(number(fields, 'start')), sourceInSamples: samples(number(fields, 'source')),
        durationSamples: samples(number(fields, 'length')), gain: number(fields, 'gain'), muted: fields.has('muted') } }]), <>
        <div className="form-pair">{numeric('start', '剧集起点（ms）', ms(item.startSamples), 0.001)}
          {numeric('source', '源入点（ms）', ms(item.sourceInSamples), 0.001)}
          {numeric('length', '保留时长（ms）', ms(item.durationSamples), 0.001)}
          {numeric('gain', '音量（%）', item.gain, 1, 200)}</div>
        <label className="check"><input type="checkbox" name="muted" defaultChecked={item.muted}/> 静音</label>
      </>, JSON.stringify(item))}
    </>;
  }
  return <>
    <h3>原声</h3>
    {form(fields => edit([{ type: 'setGain', track: 'original', gain: number(fields, 'gain') }]),
      numeric('gain', '主视频原声音量（%）', draft.originalGain, 1, 200), String(draft.originalGain))}
    <p className="muted">选择时间线上的片段，查看相应的剪辑属性。</p>
  </>;
}
