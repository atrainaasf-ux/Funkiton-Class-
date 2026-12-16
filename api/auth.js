const crypto = require('node:crypto');
const { Pool } = require('pg');

const pool = globalThis.__funkitonPool || (globalThis.__funkitonPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 8000
}));

function json(res, status, body) {
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.send(JSON.stringify(body));
}
function hash(value, salt) {
  return crypto.scryptSync(value, salt, 64).toString('hex');
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function cookie(req, name) {
  const raw = req.headers.cookie || '';
  const part = raw.split(';').map(x => x.trim()).find(x => x.startsWith(name + '='));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}
function sign(value) {
  return crypto.createHmac('sha256', process.env.SESSION_SECRET).update(value).digest('hex');
}
function sessionCookie(res, value, maxAge) {
  res.setHeader('Set-Cookie', 'fc_session=' + encodeURIComponent(value) + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + maxAge);
}
async function schema() {
  await pool.query(`CREATE TABLE IF NOT EXISTS fc_accounts (
    id BIGSERIAL PRIMARY KEY, login VARCHAR(32) UNIQUE NOT NULL,
    display_name VARCHAR(80) NOT NULL, role VARCHAR(16) NOT NULL CHECK (role IN ('admin','teacher','student')),
    salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query("ALTER TABLE fc_accounts ADD COLUMN IF NOT EXISTS class_code VARCHAR(8)");
  await pool.query(`CREATE TABLE IF NOT EXISTS fc_invites (
    id BIGSERIAL PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, role VARCHAR(16) NOT NULL CHECK (role IN ('teacher','student')),
    created_by BIGINT NOT NULL REFERENCES fc_accounts(id), expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ
  )`);
  await pool.query("ALTER TABLE fc_invites ADD COLUMN IF NOT EXISTS target_login VARCHAR(32)");
  await pool.query(`CREATE TABLE IF NOT EXISTS fc_assignments (
    id BIGSERIAL PRIMARY KEY, class_code VARCHAR(8) NOT NULL, subject VARCHAR(80) NOT NULL,
    title VARCHAR(180) NOT NULL, due_date DATE NOT NULL, created_by BIGINT NOT NULL REFERENCES fc_accounts(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS fc_announcements (
    id BIGSERIAL PRIMARY KEY, class_code VARCHAR(8) NOT NULL, message VARCHAR(600) NOT NULL,
    created_by BIGINT NOT NULL REFERENCES fc_accounts(id), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
}
async function current(req) {
  const raw = cookie(req, 'fc_session');
  const dot = raw.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = raw.slice(0, dot), signature = raw.slice(dot + 1);
  if (!safeEqual(signature, sign(payload))) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch (_) { return null; }
  if (!data.id || data.exp < Date.now()) return null;
  const result = await pool.query('SELECT id, login, display_name, role FROM fc_accounts WHERE id=$1', [data.id]);
  return result.rows[0] || null;
}
function setSession(res, user) {
  const payload = Buffer.from(JSON.stringify({ id: user.id, exp: Date.now() + 7 * 86400000 })).toString('base64url');
  sessionCookie(res, payload + '.' + sign(payload), 7 * 86400);
}
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow','POST'); return json(res,405,{error:'Method not allowed'}); }
  if (!process.env.DATABASE_URL || !process.env.SESSION_SECRET) return json(res,503,{error:'Сервер авторизации ещё не настроен.'});
  const body = req.body || {};
  try {
    await schema();
    const action = String(body.action || '');
    if (action === 'setup-admin') {
      const login = String(body.login || '').trim().toLowerCase();
      const password = String(body.password || '');
      const setupKey = String(body.setupKey || '');
      if (login !== 'funkiton_original' || !process.env.ADMIN_SETUP_TOKEN || !safeEqual(setupKey, process.env.ADMIN_SETUP_TOKEN)) return json(res,403,{error:'Неверный ключ первоначальной настройки.'});
      if (password.length < 12 || password.length > 200) return json(res,400,{error:'Пароль должен содержать от 12 до 200 символов.'});
      const salt = crypto.randomBytes(16).toString('hex');
      const exists = await pool.query("SELECT id FROM fc_accounts WHERE role='admin' LIMIT 1");
      let result;
      if (exists.rowCount) {
        result = await pool.query("UPDATE fc_accounts SET login=$1, display_name=$2, salt=$3, password_hash=$4 WHERE id=$5 RETURNING id,login,display_name,role",
          [login,'Funkiton Original',salt,hash(password,salt),exists.rows[0].id]);
      } else {
        result = await pool.query("INSERT INTO fc_accounts(login,display_name,role,salt,password_hash) VALUES($1,$2,'admin',$3,$4) RETURNING id,login,display_name,role",
          [login,'Funkiton Original',salt,hash(password,salt)]);
      }
      setSession(res,result.rows[0]);
      return json(res,200,{user:result.rows[0],passwordReset:!!exists.rowCount});
    }
    if (action === 'register') {
      const login=String(body.login||'').trim().toLowerCase(), password=String(body.password||''), name=String(body.name||'').trim();
      const invite=String(body.invite||'').trim();
      if (!/^[a-z0-9_]{3,32}$/.test(login) || name.length<2 || name.length>80 || password.length<12 || password.length>200) return json(res,400,{error:'Проверь логин, имя и пароль (не менее 12 символов).'});
      const tokenHash=crypto.createHash('sha256').update(invite).digest('hex');
      const inv=await pool.query('SELECT * FROM fc_invites WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() FOR UPDATE',[tokenHash]);
      if (!inv.rowCount) return json(res,403,{error:'Нужно действующее приглашение администратора.'});
      const salt=crypto.randomBytes(16).toString('hex');
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        const locked=await client.query('SELECT * FROM fc_invites WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() FOR UPDATE',[tokenHash]);
        if(!locked.rowCount) { await client.query('ROLLBACK'); return json(res,403,{error:'Приглашение уже использовано или истекло.'}); }
        const ins=await client.query('INSERT INTO fc_accounts(login,display_name,role,salt,password_hash) VALUES($1,$2,$3,$4,$5) RETURNING id,login,display_name,role',[login,name,locked.rows[0].role,salt,hash(password,salt)]);
        await client.query('UPDATE fc_invites SET used_at=NOW() WHERE id=$1',[locked.rows[0].id]);
        await client.query('COMMIT'); setSession(res,ins.rows[0]); return json(res,201,{user:ins.rows[0]});
      } catch(e) { await client.query('ROLLBACK'); if(e.code==='23505')return json(res,409,{error:'Логин уже занят.'}); throw e; }
      finally { client.release(); }
    }
    if (action === 'login') {
      const login=String(body.login||'').trim().toLowerCase(), password=String(body.password||'');
      const r=await pool.query('SELECT * FROM fc_accounts WHERE login=$1',[login]);
      if(!r.rowCount || !safeEqual(hash(password,r.rows[0].salt),r.rows[0].password_hash)) return json(res,401,{error:'Неверный логин или пароль.'});
      setSession(res,r.rows[0]); return json(res,200,{user:{id:r.rows[0].id,login:r.rows[0].login,display_name:r.rows[0].display_name,role:r.rows[0].role}});
    }
    if (action === 'sync-local-accounts') {
      const rows = Array.isArray(body.accounts) ? body.accounts.slice(0,100) : [];
      let synced = 0;
      for (const item of rows) {
        const login = String(item.login || '').trim().toLowerCase();
        const name = String(item.name || '').trim().slice(0,80);
        const grade = Number(item.grade);
        const letter = String(item.letter || '').trim().slice(0,1).toUpperCase();
        if (!/^[a-z0-9_]{3,20}$/.test(login) || name.length < 2 || !Number.isInteger(grade) || grade < 1 || grade > 11 || !/^[А-ЯA-Z]$/.test(letter)) continue;
        const classCode = String(grade) + letter;
        const salt = crypto.randomBytes(16).toString('hex');
        const passwordHash = hash(crypto.randomBytes(32).toString('hex'), salt);
        await pool.query(
          "INSERT INTO fc_accounts(login,display_name,role,salt,password_hash,class_code) VALUES($1,$2,'student',$3,$4,$5) ON CONFLICT(login) DO UPDATE SET display_name=EXCLUDED.display_name,class_code=EXCLUDED.class_code WHERE fc_accounts.role='student'",
          [login,name,salt,passwordHash,classCode]
        );
        synced++;
      }
      return json(res,200,{ok:true,synced});
    }
    if (action === 'claim-existing') {
      const login=String(body.login||'').trim().toLowerCase();
      const password=String(body.password||'');
      const invite=String(body.invite||'').trim();
      const name=String(body.name||login).trim().slice(0,80),grade=Number(body.grade),letter=String(body.letter||'').trim().slice(0,1).toUpperCase();
      if(!/^[a-z0-9_]{3,32}$/.test(login)||password.length<12||password.length>200||!invite||name.length<2||!Number.isInteger(grade)||grade<1||grade>11||! /^[А-ЯA-Z]$/.test(letter)) return json(res,400,{error:'Проверь логин, имя, класс, пароль (от 12 символов) и приглашение.'});
      const tokenHash=crypto.createHash('sha256').update(invite).digest('hex');
      const client=await pool.connect();
      try {
        await client.query('BEGIN');
        const iv=await client.query("SELECT * FROM fc_invites WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW() AND role='student' AND target_login=$2 FOR UPDATE",[tokenHash,login]);
        if(!iv.rowCount){await client.query('ROLLBACK');return json(res,403,{error:'Приглашение не подходит этому логину или уже использовано.'});}
        let acc=await client.query("SELECT id,login,display_name,role FROM fc_accounts WHERE login=$1 FOR UPDATE",[login]);
        if(acc.rowCount&&acc.rows[0].role!=='student'){await client.query('ROLLBACK');return json(res,409,{error:'Этот логин уже используется серверным аккаунтом другого типа.'});}
        const salt=crypto.randomBytes(16).toString('hex');
        let user;
        if(acc.rowCount){
          const updated=await client.query('UPDATE fc_accounts SET display_name=$1,class_code=$2,salt=$3,password_hash=$4 WHERE id=$5 RETURNING id,login,display_name,role',[name,String(grade)+letter,salt,hash(password,salt),acc.rows[0].id]);
          user=updated.rows[0];
        }else{
          const inserted=await client.query("INSERT INTO fc_accounts(login,display_name,role,class_code,salt,password_hash) VALUES($1,$2,'student',$3,$4,$5) RETURNING id,login,display_name,role",[login,name,String(grade)+letter,salt,hash(password,salt)]);
          user=inserted.rows[0];
        }
        await client.query('UPDATE fc_invites SET used_at=NOW() WHERE id=$1',[iv.rows[0].id]);
        await client.query('COMMIT');setSession(res,user);return json(res,200,{user});
      } catch(e){await client.query('ROLLBACK');throw e;} finally{client.release();}
    }
    if (action === 'list-accounts') {
      const user = await current(req);
      if (!user || user.role !== 'admin') return json(res,403,{error:'Для просмотра общего списка войдите в серверную панель администратора.'});
      const result = await pool.query("SELECT login,display_name,role,class_code,created_at FROM fc_accounts ORDER BY created_at DESC LIMIT 500");
      return json(res,200,{accounts:result.rows});
    }
    if (action === 'me') { const user=await current(req); return user?json(res,200,{user}):json(res,401,{error:'Не выполнен вход.'}); }
    if (action === 'logout') { sessionCookie(res,'',0); return json(res,200,{ok:true}); }
    if (action === 'invite') {
      const user=await current(req);
      if(!user || user.role!=='admin') return json(res,403,{error:'Только администратор может приглашать.'});
      const role=body.role==='teacher'?'teacher':'student';
      const targetLogin=role==='student'?String(body.login||'').trim().toLowerCase():null;
      if(role==='student'&&!/^[a-z0-9_]{3,20}$/.test(targetLogin||'')) return json(res,400,{error:'Для приглашения ученика укажи точный логин.'});
      const token=crypto.randomBytes(24).toString('base64url');
      await pool.query("INSERT INTO fc_invites(token_hash,role,created_by,expires_at,target_login) VALUES($1,$2,$3,NOW()+INTERVAL '7 days',$4)",[crypto.createHash('sha256').update(token).digest('hex'),role,user.id,targetLogin]);
      return json(res,200,{invite:token,role,targetLogin,expiresInDays:7});
    }
    return json(res,400,{error:'Неизвестное действие.'});
  } catch(error) {
    console.error('Funkiton auth error:',error.code||error.name||'unknown');
    return json(res,500,{error:'Ошибка сервера авторизации.'});
  }
};
