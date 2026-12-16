const { Pool } = require('pg');
const crypto = require('node:crypto');
const chatLimits = globalThis.__fcChatLimits || (globalThis.__fcChatLimits = new Map());
const pool = globalThis.__funkitonPool || (globalThis.__funkitonPool = new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:3,idleTimeoutMillis:10000,connectionTimeoutMillis:8000}));
function json(res,status,body){res.status(status);res.setHeader('Content-Type','application/json; charset=utf-8');res.setHeader('Cache-Control','no-store');return res.send(JSON.stringify(body));}
function safeEqual(a,b){const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&require('node:crypto').timingSafeEqual(x,y);}
function cookie(req,name){const p=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='));return p?decodeURIComponent(p.slice(name.length+1)):'';}
function sign(v){return require('node:crypto').createHmac('sha256',process.env.SESSION_SECRET).update(v).digest('hex');}
async function current(req){const raw=cookie(req,'fc_session'),i=raw.lastIndexOf('.');if(i<1)return null;const p=raw.slice(0,i);if(!safeEqual(raw.slice(i+1),sign(p)))return null;let d;try{d=JSON.parse(Buffer.from(p,'base64url').toString())}catch(_){return null}if(!d.id||d.exp<Date.now())return null;const r=await pool.query('SELECT id,login,display_name,role FROM fc_accounts WHERE id=$1',[d.id]);return r.rows[0]||null;}
module.exports=async function(req,res){
 if(!process.env.DATABASE_URL||!process.env.SESSION_SECRET)return json(res,503,{error:'Сервер не настроен.'});
 try{
  await pool.query(`CREATE TABLE IF NOT EXISTS fc_chat_messages (
   id BIGSERIAL PRIMARY KEY, class_code VARCHAR(8) NOT NULL, display_name VARCHAR(80) NOT NULL,
   message VARCHAR(300) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS fc_dm_messages (id BIGSERIAL PRIMARY KEY,sender_id BIGINT NOT NULL REFERENCES fc_accounts(id),recipient_id BIGINT NOT NULL REFERENCES fc_accounts(id),message VARCHAR(1000) NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`); await pool.query('CREATE INDEX IF NOT EXISTS fc_dm_pair_idx ON fc_dm_messages(sender_id,recipient_id,id)');
  const u=await current(req), action=String(req.query.action||req.body?.action||'list');
  if(action==='dm-list'||action==='dm-send'){
   if(!u||u.role!=='student')return json(res,401,{error:'Для личных сообщений войди в серверный аккаунт через Funkiton Gifts.'});
   const own=String(u.login||'').toLowerCase();
   if(String(req.body?.login||'').trim().toLowerCase()!==own)return json(res,403,{error:'Войди в Funkiton Gifts под тем же логином, что и в приложении.'});
   const peer=String(req.body?.with||req.body?.to||'').trim().toLowerCase();
   if(!/^[a-z0-9_]{3,32}$/.test(peer)||peer===own)return json(res,400,{error:'Проверь логин собеседника.'});
   const recipient=await pool.query("SELECT id,login FROM fc_accounts WHERE login=$1 AND role='student'",[peer]);
   if(!recipient.rowCount)return json(res,404,{error:'Такой ученик не найден или ещё не привязал аккаунт к серверу.'});
   const peerId=recipient.rows[0].id;
   if(action==='dm-list'){
    const r=await pool.query("SELECT m.id,s.login AS sender_login,m.message,m.created_at FROM fc_dm_messages m JOIN fc_accounts s ON s.id=m.sender_id WHERE (m.sender_id=$1 AND m.recipient_id=$2) OR (m.sender_id=$2 AND m.recipient_id=$1) ORDER BY m.id DESC LIMIT 100",[u.id,peerId]);
    return json(res,200,{peer:peer,messages:r.rows.reverse()});
   }
   if(req.method!=='POST')return json(res,405,{error:'Method not allowed'});
   const message=String(req.body?.message||'').trim();
   if(!message||message.length>1000)return json(res,400,{error:'Сообщение должно быть от 1 до 1000 символов.'});
   const ip=String(req.headers['x-forwarded-for']||'unknown').split(',')[0].trim(),key=crypto.createHash('sha256').update(ip+':dm:'+own).digest('hex');
   const now=Date.now(),entry=chatLimits.get(key);
   if(entry&&entry.until>now&&entry.count>=20)return json(res,429,{error:'Слишком часто. Подожди минуту.'});
   if(!entry||entry.until<=now)chatLimits.set(key,{count:1,until:now+60000});else entry.count++;
   const r=await pool.query("INSERT INTO fc_dm_messages(sender_id,recipient_id,message) VALUES($1,$2,$3) RETURNING id,message,created_at",[u.id,peerId,message]);
   return json(res,201,{message:r.rows[0]});
  }
  if(action==='chat-list'){
   const cls=String(req.query.class||'').toUpperCase();
   if(!/^(7|8|9|10|11)[А-ЯA-Z]$/.test(cls))return json(res,400,{error:'Неверный класс.'});
   const r=await pool.query('SELECT id,display_name,message,created_at FROM fc_chat_messages WHERE class_code=$1 ORDER BY id DESC LIMIT 100',[cls]);
   return json(res,200,{messages:r.rows.reverse()});
  }
  if(action==='chat-send'){
   if(req.method!=='POST')return json(res,405,{error:'Method not allowed'});
   const cls=String(req.body?.class||'').toUpperCase(),name=String(req.body?.name||'Ученик').trim().slice(0,80),message=String(req.body?.message||'').trim();
   if(!/^(7|8|9|10|11)[А-ЯA-Z]$/.test(cls)||!message||message.length>300)return json(res,400,{error:'Проверь сообщение.'});
   const ip=String(req.headers['x-forwarded-for']||'unknown').split(',')[0].trim();
   const key=crypto.createHash('sha256').update(ip+':'+cls).digest('hex');
   const now=Date.now(),entry=chatLimits.get(key);
   if(entry&&entry.until>now&&entry.count>=8)return json(res,429,{error:'Слишком часто. Подожди немного.'});
   if(!entry||entry.until<=now)chatLimits.set(key,{count:1,until:now+60000});else entry.count++;
   if(chatLimits.size>3000)chatLimits.clear();
   const r=await pool.query('INSERT INTO fc_chat_messages(class_code,display_name,message) VALUES($1,$2,$3) RETURNING id,display_name,message,created_at',[cls,name||'Ученик',message]);
   return json(res,201,{message:r.rows[0]});
  }
  if(action==='list'){
   const cls=String(req.query.class||req.body?.class||'').toUpperCase();
   if(!/^(7|8|9|10|11)[А-ЯA-Z]$/.test(cls))return json(res,400,{error:'Неверный класс.'});
   const [a,n]=await Promise.all([pool.query('SELECT id,class_code,subject,title,due_date,created_at FROM fc_assignments WHERE class_code=$1 ORDER BY due_date ASC LIMIT 100',[cls]),pool.query('SELECT id,class_code,message,created_at FROM fc_announcements WHERE class_code=$1 ORDER BY created_at DESC LIMIT 50',[cls])]);
   return json(res,200,{assignments:a.rows,announcements:n.rows});
  }
  if(!u||!['admin','teacher'].includes(u.role))return json(res,403,{error:'Доступ только учителям.'});
  if(action==='create-assignment'){
   const cls=String(req.body?.class||'').toUpperCase(),subject=String(req.body?.subject||'').trim(),title=String(req.body?.title||'').trim(),due=String(req.body?.due||'');
   if(!/^(7|8|9|10|11)[А-ЯA-Z]$/.test(cls)||!subject||subject.length>80||!title||title.length>180||!/^d{4}-d{2}-d{2}$/.test(due))return json(res,400,{error:'Проверь класс, предмет, задание и срок.'});
   const r=await pool.query('INSERT INTO fc_assignments(class_code,subject,title,due_date,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *',[cls,subject,title,due,u.id]);return json(res,201,{assignment:r.rows[0]});
  }
  if(action==='delete-assignment'){
   const id=Number(req.body?.id);if(!Number.isInteger(id))return json(res,400,{error:'Неверный ID.'});
   const r=await pool.query('DELETE FROM fc_assignments WHERE id=$1 RETURNING id',[id]);return json(res,200,{deleted:!!r.rowCount});
  }
  if(action==='announce'){
   const cls=String(req.body?.class||'').toUpperCase(),message=String(req.body?.message||'').trim();
   if(!/^(7|8|9|10|11)[А-ЯA-Z]$/.test(cls)||!message||message.length>600)return json(res,400,{error:'Проверь класс и текст объявления.'});
   const r=await pool.query('INSERT INTO fc_announcements(class_code,message,created_by) VALUES($1,$2,$3) RETURNING *',[cls,message,u.id]);return json(res,201,{announcement:r.rows[0]});
  }
  return json(res,400,{error:'Неизвестное действие.'});
 }catch(e){console.error('Funkiton classroom error:',e.code||e.name||'unknown');return json(res,500,{error:'Ошибка сервера.'})}
};
