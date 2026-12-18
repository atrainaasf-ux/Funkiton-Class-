const crypto = require('node:crypto');
const { Pool } = require('pg');
const pool = globalThis.__funkitonGiftPool || (globalThis.__funkitonGiftPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 8000
}));
function json(res,status,body){res.status(status);res.setHeader('Content-Type','application/json; charset=utf-8');res.setHeader('Cache-Control','no-store');return res.send(JSON.stringify(body));}
function cookie(req,name){const raw=req.headers.cookie||'';const part=raw.split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='));return part?decodeURIComponent(part.slice(name.length+1)):'';}
function safeEqual(a,b){const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&crypto.timingSafeEqual(x,y);}
function sign(value){return crypto.createHmac('sha256',process.env.SESSION_SECRET).update(value).digest('hex');}
async function current(req){
 const raw=cookie(req,'fc_session'),dot=raw.lastIndexOf('.');if(dot<1)return null;
 const payload=raw.slice(0,dot),sig=raw.slice(dot+1);if(!safeEqual(sig,sign(payload)))return null;
 let data;try{data=JSON.parse(Buffer.from(payload,'base64url').toString())}catch(_){return null}
 if(!data.id||data.exp<Date.now())return null;
 const r=await pool.query("SELECT id,login,display_name,role FROM fc_accounts WHERE id=$1",[data.id]);return r.rows[0]||null;
}
async function schema(){await pool.query(`CREATE TABLE IF NOT EXISTS fc_gifts (
 uid VARCHAR(80) PRIMARY KEY,
 owner_id BIGINT NOT NULL REFERENCES fc_accounts(id),
 gift_type VARCHAR(24) NOT NULL,
 serial INTEGER NOT NULL,
 gift_from VARCHAR(32),
 gift_note VARCHAR(80),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`);await pool.query("CREATE INDEX IF NOT EXISTS fc_gifts_owner_idx ON fc_gifts(owner_id)");}
module.exports=async function handler(req,res){
 if(req.method!=='POST'){res.setHeader('Allow','POST');return json(res,405,{error:'Method not allowed'});}
 if(!process.env.DATABASE_URL||!process.env.SESSION_SECRET)return json(res,503,{error:'Сервер подарков не настроен.'});
 try{
  await schema();const user=await current(req);if(!user||!['student','admin'].includes(user.role))return json(res,401,{error:'Сначала войди в серверный аккаунт.'});
  const body=req.body||{},action=String(body.action||'');
  if(action==='list'){
   const r=await pool.query("SELECT uid, gift_type AS type, serial, gift_from AS \"giftFrom\", gift_note AS \"giftNote\", EXTRACT(EPOCH FROM created_at)*1000 AS created FROM fc_gifts WHERE owner_id=$1 ORDER BY created_at DESC",[user.id]);
   return json(res,200,{items:r.rows});
  }
  if(action==='sync'){
   const items=Array.isArray(body.items)?body.items.slice(0,300):[];let added=0;
   for(const item of items){
    const uid=String(item.uid||'').slice(0,80),type=String(item.type||'').slice(0,24),serial=Number(item.serial);
    if(!/^fg[a-z0-9]+$/i.test(uid)||!['rose','star','teddy','diamond','crown','planet','plushgreen','plushpurple'].includes(type)||!Number.isSafeInteger(serial)||serial<1)continue;
    const r=await pool.query("INSERT INTO fc_gifts(uid,owner_id,gift_type,serial) VALUES($1,$2,$3,$4) ON CONFLICT(uid) DO NOTHING",[uid,user.id,type,serial]);added+=r.rowCount;
   }
   const r=await pool.query("SELECT uid, gift_type AS type, serial, gift_from AS \"giftFrom\", gift_note AS \"giftNote\", EXTRACT(EPOCH FROM created_at)*1000 AS created FROM fc_gifts WHERE owner_id=$1 ORDER BY created_at DESC",[user.id]);
   return json(res,200,{items:r.rows,added});
  }
  if(action==='transfer'){
   const uid=String(body.uid||'').slice(0,80),to=String(body.to||'').trim().toLowerCase(),note=String(body.note||'').trim().slice(0,80);
   if(!uid||! /^[a-z0-9_]{3,32}$/.test(to))return json(res,400,{error:'Проверь NFT и логин получателя.'});
   if(to===user.login)return json(res,400,{error:'Нельзя отправить подарок самому себе.'});
   const client=await pool.connect();
   try{
    await client.query('BEGIN');
    const recipient=await client.query("SELECT id,login FROM fc_accounts WHERE login=$1 AND role='student'",[to]);
    if(!recipient.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Аккаунт получателя ещё не привязан к серверу.'});}
    const gift=await client.query("SELECT uid,gift_type,serial FROM fc_gifts WHERE uid=$1 AND owner_id=$2 FOR UPDATE",[uid,user.id]);
    if(!gift.rowCount){await client.query('ROLLBACK');return json(res,404,{error:'Этот NFT не найден в твоей серверной коллекции.'});}
    await client.query("UPDATE fc_gifts SET owner_id=$1,gift_from=$2,gift_note=$3,created_at=NOW() WHERE uid=$4",[recipient.rows[0].id,user.login,note,uid]);
    await client.query('COMMIT');
    return json(res,200,{ok:true,to:recipient.rows[0].login,item:{uid:gift.rows[0].uid,type:gift.rows[0].gift_type,serial:gift.rows[0].serial}});
   }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  }
  return json(res,400,{error:'Неизвестное действие.'});
 }catch(e){console.error('Funkiton gifts error:',e.code||e.name||'unknown');return json(res,500,{error:'Ошибка сервера подарков.'});}
};
