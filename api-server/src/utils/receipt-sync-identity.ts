// Local links preserve identity across amount/number edits and repeated pulls.
export function ensureReceiptLinks(db: any) {
  db.exec(`CREATE TABLE IF NOT EXISTS ledger_online_receipt_links (
    target_key TEXT NOT NULL, online_id INTEGER NOT NULL, local_id INTEGER NOT NULL,
    PRIMARY KEY(target_key,online_id), UNIQUE(target_key,local_id))`);
}
export function onlineReceiptLink(db: any, key: string, localId: number): number | null {
  ensureReceiptLinks(db);
  const row=db.prepare('SELECT online_id FROM ledger_online_receipt_links WHERE target_key=? AND local_id=?').get(key,localId);
  return row ? Number(row.online_id) : null;
}
export function localReceiptLink(db: any, key: string, onlineId: number): number | null {
  ensureReceiptLinks(db);
  const row=db.prepare('SELECT local_id FROM ledger_online_receipt_links WHERE target_key=? AND online_id=?').get(key,onlineId);
  return row ? Number(row.local_id) : null;
}
export function rememberReceiptLink(db: any, key: string, localId: number, onlineId: number) {
  ensureReceiptLinks(db);
  const oldOnline=onlineReceiptLink(db,key,localId), oldLocal=localReceiptLink(db,key,onlineId);
  if ((oldOnline!==null&&oldOnline!==onlineId)||(oldLocal!==null&&oldLocal!==localId)) throw Error('RECEIPT_IDENTITY_CONFLICT: existing link differs; records preserved');
  db.prepare('INSERT OR IGNORE INTO ledger_online_receipt_links(target_key,online_id,local_id) VALUES(?,?,?)').run(key,onlineId,localId);
}
export function receiptNumberBase(value: string) {
  const raw=String(value||'').trim();
  const match=raw.match(/^((?:RCP|REC-W)-[0-9]{4}-[0-9]{4,})(?:-[0-9]+)?$/);
  return match?.[1]||raw;
}
export function uniqueLocalReceiptNumber(db: any, requested: string, id: number | null) {
  let number=String(requested||'').trim();if(!number)throw Error('Receipt number is required');
  const base=receiptNumberBase(number);let suffix=0;
  while(db.prepare('SELECT id FROM receipts WHERE receipt_number=? AND (? IS NULL OR id<>?) LIMIT 1').get(number,id,id))number=base+'-'+(++suffix);
  return number;
}
// Caller owns BEGIN/COMMIT and the receipt advisory lock.
export async function uniqueOnlineReceiptNumber(client: any, requested: string, id: number | null) {
  let number=String(requested||'').trim();if(!number)throw Error('Receipt number is required');
  const base=receiptNumberBase(number);let suffix=0;
  while((await client.query('SELECT id FROM receipts WHERE receipt_number=$1 AND ($2::integer IS NULL OR id<>$2) LIMIT 1',[number,id])).rows?.length)number=base+'-'+(++suffix);
  return number;
}
export async function sharedReceiptNumber(db: any, client: any, requested: string, localId: number | null, onlineId: number | null) {
  let number=requested;
  for(;;){
    number=uniqueLocalReceiptNumber(db,number,localId);
    const remote=await uniqueOnlineReceiptNumber(client,number,onlineId);
    if(remote===number)return number;
    number=remote;
  }
}
export async function normalizeOnlineReceiptNumber(client: any, receipt: any, db: any, localId: number | null) {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(68291306)');
    const current=(await client.query('SELECT receipt_number FROM receipts WHERE id=$1 FOR UPDATE',[Number(receipt.id)])).rows?.[0];
    if(!current)throw Error('Online receipt disappeared during synchronization');
    const number=await sharedReceiptNumber(db,client,current.receipt_number,localId,Number(receipt.id));
    if(number!==current.receipt_number){
      await client.query('UPDATE receipts SET receipt_number=$1 WHERE id=$2',[number,Number(receipt.id)]);
      await client.query("UPDATE customer_ledger SET reference_number=$1 WHERE receipt_id=$2 AND reference_type='receipt'",[number,Number(receipt.id)]);
    }
    await client.query('COMMIT');return number;
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
}
export function nextLocalReceiptNumber(db: any, year: number) {
  let sequence=0;
  for(const row of db.prepare('SELECT receipt_number FROM receipts').all()){
    const match=String(row.receipt_number||'').match(/^RCP-([0-9]{4})-([0-9]+)(?:-[0-9]+)?$/);
    if(match&&Number(match[1])===year)sequence=Math.max(sequence,Number(match[2]));
  }
  return 'RCP-'+year+'-'+String(sequence+1).padStart(4,'0');
}
