import { createServer } from 'node:http';
import { okpayError } from './okpay-client.js';

const PATH = '/v1/payments/okpay/notify';
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function createOkpayTopup({ledger,client,notify,onError=()=>{},host='172.19.0.1',port=24083,intervalMs=30_000}={}) {
 if (!ledger || !client || typeof notify!=='function') throw okpayError('OKPAY_INVALID_CONFIG');
 const controller=new AbortController(), creating=new Map(), checking=new Map(), cooldown=new Map();
 let closed=false,timer,active,notificationActive,server,lastScanAt=null,cursor,oldCursor,callbackActive=0;
 function report(e) { try { onError({code:/^OKPAY_[A-Z_]+$/.test(e?.code||'')?e.code:'OKPAY_OPERATION_FAILED'}); } catch {} }
 async function settle(order,{force=false}={}) {
  if (['paid','review'].includes(order.status)) return order;
  const last=cooldown.get(order.id);
  if(!force && last && Date.now()-last<5000) return order;
  let task=checking.get(order.id);
  if(!task) {
   if(checking.size>=8) throw okpayError('OKPAY_BUSY');
   task=(async()=>{
    const payment=await client.query(order,{signal:controller.signal});
    if(payment.paid) await ledger.applyOkpayPayment(payment);
    return ledger.getOkpayOrder(order.userId,order.id);
   })().finally(()=>{checking.delete(order.id);cooldown.set(order.id,Date.now());if(cooldown.size>2000)cooldown.delete(cooldown.keys().next().value);});
   checking.set(order.id,task);
  }
  return task;
 }
 async function createOrder(userId,baseUsdt,{product}={}) {
  if(closed)throw okpayError('OKPAY_STOPPING');
  const key=String(userId)+':'+baseUsdt+':'+String(product||'tokens');
  let task=creating.get(key);
  if(!task) {
   if(creating.size>=8)throw okpayError('OKPAY_BUSY');
   task=(async()=>{
    const order=await ledger.reserveOkpayOrder(userId,baseUsdt,{merchantId:client.appId,...(product?{product}:{})});
    if(order.reused) {
     if(order.payUrl || ['paid','review'].includes(order.status))return order;
     try { return await settle(order); } catch(e) { report(e); return order; }
    }
    try { const checkout=await client.create(order,{signal:controller.signal});return await ledger.attachOkpayOrder(order.id,checkout); }
    catch(e) { report(e);throw Object.assign(okpayError('OKPAY_CREATE_UNCERTAIN'),{order}); }
   })().finally(()=>creating.delete(key));
   creating.set(key,task);
  }
  return structuredClone(await task);
 }
 function notifications() {
  if(closed)return Promise.resolve();
  if(notificationActive)return notificationActive;
  notificationActive=(async()=>{
   const notices=await ledger.listOkpayNotifications({limit:5});
   await Promise.allSettled(notices.map(async notice=>{
    try { await notify(notice,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});await ledger.markOkpayNotified(notice.orderId); }
    catch(e) { report(e);if(!closed)await ledger.deferOkpayNotification(notice.orderId,{retryAfterMs:Math.min(3600000,25000*2**Math.min(notice.attempts||0,8))}); }
   }));
  })().finally(()=>{notificationActive=undefined;});
  return notificationActive;
 }
 async function runOnce() {
  const cutoff=Date.now()-86400000;
  const orders=await ledger.listPendingOkpayOrders({limit:24,createdAfter:cutoff,merchantId:client.appId,...(cursor?{afterId:cursor}:{})});
  cursor=orders.length===24?orders.at(-1).id:undefined;
  for(let i=0;i<orders.length&&!closed;i+=3) await Promise.allSettled(orders.slice(i,i+3).filter(order=>order.merchantId===client.appId).map(order=>settle(order).catch(report)));
  const old=await ledger.listPendingOkpayOrders({limit:3,createdBefore:cutoff,merchantId:client.appId,...(oldCursor?{afterId:oldCursor}:{})});
  oldCursor=old.length===3?old.at(-1).id:undefined;
  if(!closed)await Promise.allSettled(old.filter(order=>order.merchantId===client.appId).map(order=>settle(order).catch(report)));
  if(!closed)await notifications();lastScanAt=Date.now();
 }
 function tick() {
  if(closed||active)return active;
  active=runOnce().catch(report).finally(()=>{active=undefined;if(!closed){timer=setTimeout(tick,intervalMs);timer.unref?.();}});return active;
 }
 async function receive(req,res) {
  const reply=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  if(req.url!==PATH)return reply(404,{status:'error'});
  if(req.method!=='POST')return reply(405,{status:'error'});
  if(closed||callbackActive>=8)return reply(503,{status:'retry'});
  if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return reply(415,{status:'error'});
  if(Number(req.headers['content-length']||0)>16384)return reply(413,{status:'error'});
  callbackActive++;
  try {
   const chunks=[];let bytes=0;
   for await(const chunk of req){bytes+=chunk.length;if(bytes>16384)return reply(413,{status:'error'});chunks.push(chunk);}
   let payload;try{payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return reply(400,{status:'error'});}
   if(!client.verifyCallback(payload))return reply(400,{status:'error'});
   const id=payload.data.unique_id;
   if(typeof id!=='string'||!ID.test(id))return reply(400,{status:'error'});
   // A signed callback is a wake-up signal. Only the authenticated status query
   // with matching immutable order facts is allowed to add tokens.
   const order=await ledger.getOkpayOrderForCallback(id);
   if(!order)return reply(404,{status:'error'});
   // Check identity even for previously settled orders: settle() can return
   // those without making another provider query.
   if(order.merchantId!==client.appId || order.providerOrderId && payload.data.order_id!==undefined && payload.data.order_id!==order.providerOrderId)return reply(400,{status:'error'});
   const latest=await settle(order);
   if(!['paid','review'].includes(latest.status))return reply(409,{status:'retry'});
   reply(200,{status:'success'});
   void notifications().catch(report);
  }catch(e){report(e);if(!res.headersSent)reply(503,{status:'retry'});}
  finally{callbackActive--;}
 }
 return {
  createOrder,
  async getOrder(userId,id){const order=await ledger.getOkpayOrder(userId,id);if(!order)return null;try{return await settle(order);}catch(e){report(e);return {...order,queryUnavailable:true};}},
  getRecentOrders:userId=>ledger.getLatestOkpayOrders(userId,{limit:8}),
  get health(){return {lastScanAt,checking:checking.size,creating:creating.size,listening:Boolean(server?.listening),closed};},
  async start(){
   if(server)return;
   server=createServer((req,res)=>void receive(req,res));server.requestTimeout=15000;server.headersTimeout=5000;server.maxConnections=32;server.keepAliveTimeout=2000;
   await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>{server.off('error',reject);resolve();});});
   server.on('error',report);void tick();
  },
  async close(){closed=true;clearTimeout(timer);controller.abort();if(server){server.closeIdleConnections();await new Promise(r=>server.close(r));}await Promise.allSettled([active,notificationActive,...checking.values(),...creating.values()]);},
 };
}
