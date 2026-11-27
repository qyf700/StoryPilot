import { useState } from 'react';
import { CallLedger } from "./CallLedger.tsx";
import { request } from './save-queue.ts';

type Entry = {id:string; episode:string; state:string; currency:string; estimatedMinor:number|null; actualMinor:number|null;
  actualCurrency?:string;reference?:string; submissions:number; providerJobs:string[]};
const amount = (value:number|null, currency:string) => value === null ? '待核对' : currency + ' ' + (value / 100).toFixed(2);

export function CostLedger({ project }: { project:string }) {
  const [open,setOpen]=useState(false);
  const [entries,setEntries] = useState<Entry[]>([]);
  const [error,setError] = useState('');
  async function load() {
    try { setEntries(await request<Entry[]>(project + '/repair-ledger')); setError(''); }
    catch(e) { setError((e as Error).message); }
  }
  async function record(entry:Entry, form:HTMLFormElement) {
    const fields = new FormData(form);
    try {
      await request(project + '/tasks/' + entry.id + '/bill', {method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({
        actualMinor:Math.round(Number(fields.get('amount')) * 100), reference:String(fields.get('reference'))
      })});
      await load();
    } catch(e) { setError((e as Error).message); }
  }
  return <details onToggle={event => {setOpen(event.currentTarget.open);if (event.currentTarget.open) void load();}}>
    <summary>项目制作与返工费用</summary>
    {open && <CallLedger path={project+"/call-ledger"}/>}
    {entries.length === 0 && !error && <p>暂无制作或返工记录</p>}
    {entries.map(entry => <article key={entry.id}><p>{entry.episode} · 任务 {entry.id.slice(0,8)} · 提交 {entry.submissions} 次</p>
      <p>预计 {amount(entry.estimatedMinor,entry.currency)} · 账单 {amount(entry.actualMinor,entry.actualCurrency ?? entry.currency)}</p>
      {entry.providerJobs.length > 0 && <p className="review-fields">供应商任务号 {entry.providerJobs.join('、')}</p>}
      {entry.reference && <p>凭据 {entry.reference}</p>}
      {['succeeded','failed','discarded'].includes(entry.state) && <form onSubmit={e => { e.preventDefault();void record(entry,e.currentTarget); }}>
        <label>账单金额（{entry.currency}）<input name="amount" type="number" min="0" max="1000000" step="0.01" required/></label>
        <label>账单依据<input name="reference" maxLength={180} required/></label><button>记录核对结果</button></form>}</article>)}
    {error && <p role="alert">{error}</p>}
  </details>;
}
