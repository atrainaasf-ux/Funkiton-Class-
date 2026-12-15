const { Pool } = require('pg');
const pool = globalThis.__funkitonPool || (globalThis.__funkitonPool = new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:3,idleTimeoutMillis:10000,connectionTimeoutMillis:8000}));
function json(res,status,body){res.status(status);res.setHeader('Content-Type','application/json; charset=utf-8');res.setHeader('Cache-Control','no-store');return res.send(JSON.stringify(body));}
function safeEqual(a,b){const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&require('node:crypto').timingSafeEqual(x,y);}
function cookie(req,name){const p=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='));return p?decodeURIComponent(p.slice(name.length+1)):'';}
function sign(v){return require('node:crypto').createHmac('sha256',process.env.SESSION_SECRET).update(v).digest('hex');}
async function current(req){const raw=cookie(req,'fc_session'),i=raw.lastIndexOf('.');if(i<1)return null;const p=raw.slice(0,i);if(!safeEqual(raw.slice(i+1),sign(p)))return null;let d;try{d=JSON.parse(Buffer.from(p,'base64url').toString())}catch(_){return null}if(!d.id||d.exp<Date.now())return null;const r=await pool.query('SELECT id,login,display_name,role FROM fc_accounts WHERE id=$1',[d.id]);return r.rows[0]||null;}
module.exports=async function(req,res){
 if(!process.env.DATABASE_URL||!process.env.SESSION_SECRET)return json(res,503,{error:'Сервер не настроен.'});
 try{
  const u=await current(req), action=String(req.query.action||req.body?.action||'list');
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
