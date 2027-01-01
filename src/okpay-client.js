import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import { isIP } from 'node:net';

export const OKPAY_API = 'https://api.okaypay.me/shop/';
export function okpayError(code) { return Object.assign(new Error(code), { code }); }
function plain(value) { return value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
export function canonicalOkpay(payload) {
 if (!plain(payload)) throw okpayError('OKPAY_INVALID_PAYLOAD');
 const entries = [];
 function walk(object, prefix = '', depth = 0) {
  if (depth > 5) throw okpayError('OKPAY_INVALID_PAYLOAD');
  for (const [key, value] of Object.entries(object)) {
   if (!prefix && key === 'sign') continue;
   if (!/^[a-zA-Z0-9_]+$/.test(key)) throw okpayError('OKPAY_INVALID_PAYLOAD');
   const name = prefix + key;
   if (plain(value)) walk(value, name + '.', depth + 1);
   else if (value === null || value === '') continue;
   else if (['string','boolean','number'].includes(typeof value) && !(typeof value === 'number' && !Number.isFinite(value))) entries.push([name, String(value)]);
   else throw okpayError('OKPAY_INVALID_PAYLOAD');
  }
 }
 walk(payload);
 return entries.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => `${k}=${v}`).join('&');
}
export function signOkpay(payload, secret) { return createHmac('sha256', secret).update(canonicalOkpay(payload)).digest('hex').toUpperCase(); }
export function verifyOkpay(payload, secret) {
 if (!plain(payload) || typeof payload.sign !== 'string' || !/^[a-fA-F0-9]{64}$/.test(payload.sign)) return false;
 try { return timingSafeEqual(Buffer.from(payload.sign, 'hex'), Buffer.from(signOkpay(payload, secret), 'hex')); } catch { return false; }
}
export function okpayMicros(value) {
 if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,12})(?:\.\d{1,8})?$/.test(value)) throw okpayError('OKPAY_INVALID_AMOUNT');
 const [whole,fraction=''] = value.split('.');
 if (fraction.slice(6).replace(/0/g,'')) throw okpayError('OKPAY_INVALID_AMOUNT');
 return (BigInt(whole)*1000000n+BigInt(fraction.slice(0,6).padEnd(6,'0'))).toString();
}
export function validOkpayUrl(value) {
	if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u0020\u007f\\]/.test(value)) return false;
 try {
  const u = new URL(value);
  return u.protocol === 'https:' && u.hostname === 't.me' && !u.username && !u.password && !u.port && ['/okaypaybot', '/okpay'].includes(u.pathname.toLowerCase()) && u.searchParams.size === 1 && /^[a-zA-Z0-9_-]{1,200}$/.test(u.searchParams.get('start') || '') && !u.hash;
 } catch { return false; }
}

function postFormHttps(urlString, formBody, { localAddress, signal }) {
 return new Promise((resolve, reject) => {
  let settled = false;
  const finish = (err, text) => {
   if (settled) return;
   settled = true;
   if (err) reject(err);
   else resolve(text);
  };
  let target;
  try { target = new URL(urlString); } catch { return finish(okpayError('OKPAY_UNAVAILABLE')); }
  if (target.protocol !== 'https:') return finish(okpayError('OKPAY_UNAVAILABLE'));
  const payload = Buffer.from(formBody.toString(), 'utf8');
  const family = isIP(localAddress);
  const req = https.request({
   hostname: target.hostname,
   port: target.port ? Number(target.port) : 443,
   path: target.pathname + target.search,
   method: 'POST',
   localAddress,
   family,
   servername: target.hostname,
   agent: false,
   signal,
   headers: {
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': 'HTTP CLIENT',
    'Content-Length': String(payload.byteLength),
   },
  }, (res) => {
   if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
    res.resume();
    return finish(okpayError('OKPAY_UNAVAILABLE'));
   }
   let size = 0;
   const chunks = [];
   res.on('data', (chunk) => {
    size += chunk.byteLength;
    if (size > 65536) {
     req.destroy();
     return finish(okpayError('OKPAY_RESPONSE_TOO_LARGE'));
    }
    chunks.push(chunk);
   });
   res.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
   res.on('error', (err) => finish(err));
   res.on('aborted', () => finish(okpayError('OKPAY_UNAVAILABLE')));
  });
  req.on('error', (err) => finish(err));
  req.write(payload);
  req.end();
 });
}

export function createOkpayClient({ appId, secret, localAddress, fetchImpl = fetch, timeoutMs = 12_000 } = {}) {
 if (!/^\d{1,20}$/.test(String(appId)) || typeof secret !== 'string' || secret.length < 16) throw okpayError('OKPAY_INVALID_CONFIG');
 const bindAddress = localAddress === undefined || localAddress === null || localAddress === '' ? undefined : localAddress;
 if (bindAddress !== undefined && (typeof bindAddress !== 'string' || isIP(bindAddress) === 0)) throw okpayError('OKPAY_INVALID_CONFIG');
 appId = String(appId);
 async function call(method, fields, { signal } = {}) {
  const request = {...fields, id: appId, timestamp: String(Math.floor(Date.now()/1000)), nonce: randomBytes(8).toString('hex')};
  request.sign = signOkpay(request, secret);
  try {
   const combinedSignal = signal ? AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
   const form = new URLSearchParams(request);
   let rawText;
   if (bindAddress && fetchImpl === fetch) {
    rawText = await postFormHttps(OKPAY_API+method, form, { localAddress: bindAddress, signal: combinedSignal });
   } else {
    const response = await fetchImpl(OKPAY_API+method, {method:'POST', redirect:'error', headers:{'Content-Type':'application/x-www-form-urlencoded','User-Agent':'HTTP CLIENT'}, body:form, signal:combinedSignal});
    if (!response.ok) throw okpayError('OKPAY_UNAVAILABLE');
    const reader = response.body.getReader(); let size=0; const chunks=[];
    try { for (;;) { const {done,value}=await reader.read(); if(done)break; size+=value.byteLength;if(size>65536)throw okpayError('OKPAY_RESPONSE_TOO_LARGE');chunks.push(value); } }
    finally { await reader.cancel().catch(()=>{}); }
    rawText = Buffer.concat(chunks).toString('utf8');
   }
   const body = JSON.parse(rawText);
   // Unsigned provider failures never authorize settlement.
   if (body.status !== 'success' || body.code !== 200) throw okpayError('OKPAY_PROVIDER_REJECTED');
   if (!verifyOkpay(body,secret) || String(body.id)!==appId || !plain(body.data)) throw okpayError('OKPAY_INVALID_SIGNATURE');
   return body.data;
  } catch(error) { if (/^OKPAY_/.test(error?.code || '')) throw error; throw okpayError('OKPAY_UNAVAILABLE'); }
 }
 return {
  appId,
  verifyCallback(payload) { return verifyOkpay(payload,secret) && String(payload.id)===appId && payload.status==='success' && payload.code===200 && plain(payload.data); },
  async create(order, options) {
   if (order.merchantId!==appId || order.currency!=='USDT') throw okpayError('OKPAY_ORDER_MISMATCH');
   const amount = BigInt(order.amountMicros);
   const data = await call('payLink',{unique_id:order.id,amount:`${amount/1000000n}.${String(amount%1000000n).padStart(6,'0')}`,coin:'USDT',name:order.product==='unlimited_code'?'13u 无限token（限时福利）':'机器人 token 充值'},options);
   if (typeof data.order_id!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.order_id) || !validOkpayUrl(data.pay_url) || ![0,1].includes(data.status)) throw okpayError('OKPAY_INVALID_RESPONSE');
   // Some provider versions return only the checkout. When order details are
   // included, never attach a checkout that disagrees with the reservation.
   if ((Object.hasOwn(data, 'unique_id') && data.unique_id !== order.id)
    || (Object.hasOwn(data, 'coin') && data.coin !== order.currency)
    || (Object.hasOwn(data, 'amount') && okpayMicros(String(data.amount)) !== order.amountMicros)) {
    throw okpayError('OKPAY_ORDER_MISMATCH');
   }
   return {providerOrderId:data.order_id,payUrl:data.pay_url};
  },
  async query(order,options) {
   if (order.merchantId!==appId || order.currency!=='USDT') throw okpayError('OKPAY_ORDER_MISMATCH');
   const data = await call('checkDeposit',{unique_id:order.id},options);
   const amtRaw = typeof data.amount === 'number' ? String(data.amount) : data.amount;
   if (data.unique_id!==order.id || typeof data.order_id!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.order_id) || order.providerOrderId && data.order_id!==order.providerOrderId || ![0,1].includes(data.status) || okpayMicros(amtRaw)!==order.amountMicros || (data.coin!==undefined && data.coin!=='USDT')) throw okpayError('OKPAY_ORDER_MISMATCH');
   return {paid:data.status===1,orderId:order.id,merchantId:appId,providerOrderId:data.order_id,transactionId:data.order_id,currency:order.currency,amountMicros:order.amountMicros,paidAt:Date.now()};
  },
 };
}
