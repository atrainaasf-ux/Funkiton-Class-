const crypto = require('node:crypto');
const { Pool } = require('pg');
const pool = globalThis.__funkitonPool || (globalThis.__funkitonPool = new Pool({
  connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false },
  max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000
}));
function safeEqual(a,b){const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&crypto.timingSafeEqual(x,y)}
function cookie(req,name){const raw=req.headers.cookie||'',part=raw.split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='));if(!part)return '';try{return decodeURIComponent(part.slice(name.length+1))}catch(_){return ''}}
function sign(value){return crypto.createHmac('sha256',process.env.SESSION_SECRET).update(value).digest('hex')}
async function getCurrentAccount(req){
 if(!process.env.SESSION_SECRET||!process.env.DATABASE_URL)return null;
 const raw=cookie(req,'fc_session'),dot=raw.lastIndexOf('.');if(dot<1)return null;
 const payload=raw.slice(0,dot),signature=raw.slice(dot+1);if(!safeEqual(signature,sign(payload)))return null;
 let data;try{data=JSON.parse(Buffer.from(payload,'base64url').toString())}catch(_){return null}
 if(!data.id||!Number.isFinite(data.exp)||data.exp<Date.now())return null;
 const result=await pool.query('SELECT id, login, display_name, role FROM fc_accounts WHERE id=$1',[data.id]);return result.rows[0]||null;
}
module.exports={getCurrentAccount};
