import { useEffect, useState, type FormEvent } from 'react';
import {request} from './save-queue.ts';

type Bill={actualMinor:number;currency:string;reference:string};
type Call={taskId:string;attempt:number;receipt:string|null;provider:string|null;kind:string;episode:string;bill:Bill|null};
type Report={calls:Call[];pending:number;unpriced:number;reserved:Record<string,number>;totals:Record<string,number>;budgets:{currency:string;limitMinor:number}[]};
const units=['CNY','USD','SGD','EUR'];
export function CallLedger({path}:{path:string}) {
  const [data,setData]=useState<Report|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [result, setResult] = useState('');
  useEffect(()=>{let live=true;request<Report>(path).then(d=>{if(live)setData(d);}).catch(e=>{if(live)setError(e.message);});return ()=>{live=false;};},[path]);
  async function submit(e:FormEvent<HTMLFormElement>,call?:Call){
    e.preventDefault();if(!data || busy)return;
    const f=new FormData(e.currentTarget),currency=String(f.get('currency')),minor=Math.round(Number(f.get('amount'))*100);
    const body=call?{taskId:call.taskId,attempt:call.attempt,currency,actualMinor:minor,reference:f.get('reference')}:
      {currency,limitMinor:minor,previousMinor:data.budgets.find(b=>b.currency===currency)?.limitMinor??null};
    setBusy(true);setError('');
    try{await request(path+(call?'/bill':'/budget'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});}
    catch(e){setError((e as Error).message);}
    finally{try{setData(await request<Report>(path));}catch(e){setError((e as Error).message);}setBusy(false);}
  }
  async function importBills(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || busy) return;
    const form = event.currentTarget;
    const file = new FormData(form).get('bills');
    if (!(file instanceof File) || !file.size || file.size > 512 * 1024) {
      setError('请选择 512 KB 以内的 JSON 账单');
      return;
    }
    setBusy(true);
    setError('');
    setResult('');
    try {
      const entries: unknown = JSON.parse(await file.text());
      if (!Array.isArray(entries)) throw new Error('账单 JSON 应是一组记录');
      const imported = await request<{ applied: number; unchanged: number }>(path + '/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries })
      });
      form.reset();
      setResult('新增 ' + imported.applied + ' 条，已核对 ' + imported.unchanged + ' 条');
      setData(await request<Report>(path));
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const money=<><label>币种<select name="currency">{units.map(u=><option key={u}>{u}</option>)}</select></label>
    <label>金额<input name="amount" type="number" required min="0" step=".01" max="1000000"/></label></>;
  return <section><h3>逐次媒体费用</h3>{error && <p role="alert">{error}</p>}{data && <>
    <p>已提交 {data.calls.length} 次，待核账 {data.pending} 次，其中 {data.unpriced} 次缺少报价</p>
    {units.filter(u=>u in data.totals || u in data.reserved || data.budgets.some(b=>b.currency===u)).map(u=>{
      const paid=data.totals[u]??0,held=data.reserved[u]??0,limit=data.budgets.find(b=>b.currency===u)?.limitMinor;
      return <p key={u}>{u} 已核实付 {(paid/100).toFixed(2)} · 待核预估 {(held/100).toFixed(2)}{limit!==undefined && ' · 项目预算 '+(limit/100).toFixed(2)+' · 预计可用 '+(data.unpriced?'待核账':((limit-paid-held)/100).toFixed(2))}</p>;})}
    <details><summary>按回执导入账单</summary>
      <p>JSON 数组每条填写 provider、receipt、actualMinor、currency 和 reference。金额为最小货币单位。</p>
      <form onSubmit={event => void importBills(event)}>
        <label>账单文件<input type="file" name="bills" accept=".json,application/json" required /></label>
        <button disabled={busy}>核对并导入</button>
      </form>
      {result && <p role="status">{result}</p>}
    </details>
    <details><summary>调整项目核账预算</summary><form onSubmit={e=>void submit(e)}>{money}<button disabled={busy}>保存项目预算</button></form></details>
    {data.calls.map(c=><details key={c.taskId+':'+c.attempt}><summary>{c.episode} · {({speech:'配音',video:'视频',frame:'首帧',referenceImage:'参考图'} as Record<string,string>)[c.kind]} · {c.bill?'已核':'待核'}</summary>
      <p>本地 {c.taskId} · 第 {c.attempt} 次 · {c.provider && c.provider + ' · '}回执 {c.receipt??'待核实'}</p>
      {c.bill?<p>{c.bill.currency} {(c.bill.actualMinor/100).toFixed(2)} · {c.bill.reference}</p>:
        <form onSubmit={e=>void submit(e,c)}>{money}<label>账单凭据<input name="reference" required maxLength={180}/></label><button disabled={busy}>核对本次提交</button></form>}</details>)}</>}</section>;
}
