import { integer, items, object, shortText, requireValue, Problem } from "../validation.mjs";
import { transaction } from "../db.mjs";

export function callLedger(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS media_call_bills (
    task_id TEXT NOT NULL REFERENCES production_tasks(id), attempt INTEGER NOT NULL,
    actual_minor INTEGER NOT NULL, currency TEXT NOT NULL, reference TEXT NOT NULL,
    PRIMARY KEY(task_id,attempt));
    CREATE TABLE IF NOT EXISTS project_spending_targets (
    project_id TEXT NOT NULL REFERENCES projects(id), currency TEXT NOT NULL, limit_minor INTEGER NOT NULL,
    PRIMARY KEY(project_id,currency));`);
  const jobQuery=`SELECT t.doc,e.doc AS episode FROM production_tasks t JOIN production_episodes e ON t.episode_id=e.id
    WHERE e.project_id=? AND t.kind IN ('referenceImage','frame','video','speech')`;
  const jobs=db.prepare(jobQuery+" ORDER BY t.rowid DESC");
  const jobsByParent=db.prepare(jobQuery+
    " AND json_extract(t.doc,'$.input.repairId') IN (SELECT value FROM json_each(?)) ORDER BY t.rowid DESC");
  const billFor=db.prepare("SELECT actual_minor AS actualMinor,currency,reference FROM media_call_bills WHERE task_id=? AND attempt=?");
  function rows(projectId, parentIds) {
    const calls=[];
    const selected=parentIds ? jobsByParent.all(projectId,JSON.stringify(parentIds)) : jobs.all(projectId);
    for (const row of selected) {
      const job=JSON.parse(row.doc), episode=JSON.parse(row.episode);
      const count=job.timing?.providerSubmissions ?? (job.providerJobId ? 1 : 0);
      for(let attempt=count;attempt>=1;attempt--){
        const submitted=job.submissions?.find(s=>s.attempt===attempt);
        calls.push({taskId:job.id,attempt,episode:episode.title,kind:job.kind,state:job.state,
          parentId:job.input.repairId ?? null,provider:submitted?.provider ?? job.input.providerId ?? null,
          receipt:submitted?.receipt ?? (attempt===count ? job.providerJobId : null) ?? null,
          quote:submitted?.quote ?? null, at:submitted?.at ?? null,bill:billFor.get(job.id,attempt) ?? null});
      }
    }
    return calls;
  }
  function currency(v){requireValue(["CNY","USD","EUR","SGD"].includes(v),"币种无效");return v;}
  function report(id){
    const calls=rows(id),totals=new Map(), reserved=new Map();
    let unpriced=0;
    for(const call of calls){
      if(call.bill)continue;
      if(call.quote?.status!=="estimated"){unpriced++;continue;}
      const {currency,amount}=call.quote;
      reserved.set(currency,(reserved.get(currency)??0)+Math.ceil(amount*100-1e-8));
    }
    for(const {bill} of calls)if(bill)totals.set(bill.currency,(totals.get(bill.currency)??0)+bill.actualMinor);
    const budgets=db.prepare("SELECT currency,limit_minor AS limitMinor FROM project_spending_targets WHERE project_id=?").all(id);
    return {calls,pending:calls.filter(c=>!c.bill).length,totals:Object.fromEntries(totals),reserved:Object.fromEntries(reserved),unpriced,budgets};
  }
  const insertBill=db.prepare("INSERT INTO media_call_bills VALUES(?,?,?,?,?)");
  function validateBill(input) {
    return { actualMinor: integer(input.actualMinor, 0, 100000000, "实付金额"), currency: currency(input.currency),
      reference: shortText(input.reference, "账单凭据", 180, true) };
  }
  function recordBill(entry, bill) {
    const { actualMinor, currency, reference } = bill;
    if (entry.bill) {
      if (actualMinor !== entry.bill.actualMinor || currency !== entry.bill.currency || reference !== entry.bill.reference) {
        throw new Problem(409, "bill_conflict", "该次提交已核账，请复核原始账单");
      }
      return false;
    }
    insertBill.run(entry.taskId, entry.attempt, actualMinor, currency, reference);
    return true;
  }
  function save(id,input) {
    const bill = validateBill(input);
    return transaction(db, () => {
      const entry = rows(id).find(c => c.taskId === input.taskId && c.attempt === input.attempt);
      requireValue(entry, "找不到本项目的提交");
      recordBill(entry, bill);
      return bill;
    });
  }
  function importBills(id, input) {
    const entries = items(input.entries, 100, "导入账单");
    requireValue(entries.length > 0, "请提供至少一条账单");
    const key = (provider, receipt) => JSON.stringify([provider, receipt]);
    const selected = new Set();
    const records = entries.map((raw, index) => {
      const row = object(raw, "账单");
      const provider = shortText(row.provider, "供应商标识", 160, true);
      const receipt = shortText(row.receipt, "供应商回执", 256, true);
      requireValue(!receipt.startsWith("local:"), "仅凭本地回执无法批量核账");
      const identity = key(provider, receipt);
      requireValue(!selected.has(identity), "导入账单中有重复回执");
      selected.add(identity);
      return { identity, bill: validateBill(row), index: index + 1 };
    });
    return transaction(db, () => {
      const byReceipt = new Map();
      for (const entry of rows(id)) {
        if (!entry.provider || !entry.receipt) continue;
        const identity = key(entry.provider, entry.receipt);
        byReceipt.set(identity, byReceipt.has(identity) ? null : entry);
      }
      let applied = 0;
      for (const record of records) {
        const entry = byReceipt.get(record.identity);
        if (!entry) throw new Problem(409, "bill_receipt_unmatched", "第 " + record.index + " 条的回执无法唯一匹配本项目");
        if (recordBill(entry, record.bill)) applied++;
      }
      return { applied, unchanged: records.length - applied };
    });
  }
  function budget(id,input){
    const unit=currency(input.currency),limit=integer(input.limitMinor,0,100000000,"项目预算");
    return transaction(db,()=>{
      const previous=db.prepare("SELECT limit_minor FROM project_spending_targets WHERE project_id=? AND currency=?").get(id,unit);
      if((previous?.limit_minor??null)!==input.previousMinor)throw new Problem(409,"budget_changed","项目预算已变更，请刷新");
      db.prepare("INSERT INTO project_spending_targets VALUES(?,?,?) ON CONFLICT(project_id,currency) DO UPDATE SET limit_minor=excluded.limit_minor").run(id,unit,limit);
      return {currency:unit,limitMinor:limit};
    });
  }
  function authorize(id,unit,quote){
    const target=db.prepare("SELECT limit_minor FROM project_spending_targets WHERE project_id=? AND currency=?").get(id,unit);
    if(!target)return;
    const deny=message=>{const error=new Problem(409,"project_budget",message);error.definitive=true;throw error;};
    if(quote.status!=="estimated")deny("项目已设置预算，请先配置本次调用价格");
    let spent=0;
    for(const call of rows(id)){
      if(call.bill){if(call.bill.currency===unit)spent+=call.bill.actualMinor;continue;}
      if(!call.quote || call.quote.status!=="estimated")deny("项目存在未计价的历史调用，请先逐次核账");
      if(call.quote.currency===unit)spent+=Math.ceil(call.quote.amount*100-1e-8);
    }
    if(spent+Math.ceil(quote.amount*100-1e-8)>target.limit_minor)deny("项目已核实付和待核预计金额超过预算，请核账或调整项目预算");
  }
  return {report,save,importBills,budget,authorize,forParents:rows};
}
