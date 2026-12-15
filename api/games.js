const { Pool } = require('pg');
const pool = globalThis.__funkitonGamesPool || (globalThis.__funkitonGamesPool = new Pool({
 connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3,
 idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000
}));
const allowed = new Set(['math','ttt','c4','sea','chess','memory','2048','snake','mines','rps','react']);
const labels = {math:'Быстрый счёт',ttt:'Крестики-нолики',c4:'Четыре в ряд',sea:'Морской бой',chess:'Шахматы',memory:'Найди пары','2048':'2048',snake:'Змейка',mines:'Сапёр',rps:'Камень, ножницы, бумага',react:'Проверка реакции'};
function send(res,status,data){res.status(status);res.setHeader('Content-Type','application/json; charset=utf-8');res.setHeader('Cache-Control','no-store');return res.send(JSON.stringify(data))}
module.exports=async function(req,res){
 if(!process.env.DATABASE_URL)return send(res,503,{error:'База данных не настроена.'});
 try{
  await pool.query(`CREATE TABLE IF NOT EXISTS fc_game_scores (
   login VARCHAR(80) NOT NULL, game_key VARCHAR(20) NOT NULL, player_name VARCHAR(80) NOT NULL,
   class_name VARCHAR(20) NOT NULL DEFAULT '', score INTEGER NOT NULL CHECK(score>=0),
   updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(login,game_key))`);
  if(req.method==='GET'&&req.query.action==='leaderboard'){
   const q=await pool.query(`SELECT login,MAX(player_name) AS name,MAX(class_name) AS class_name,
    SUM(score)::int AS score,COUNT(*)::int AS games_played,MAX(updated_at) AS updated_at
    FROM fc_game_scores GROUP BY login ORDER BY SUM(score) DESC,MAX(updated_at) ASC LIMIT 30`);
   return send(res,200,{rows:q.rows});
  }
  if(req.method==='POST'&&req.body?.action==='score'){
   const login=String(req.body.login||'').trim(),name=String(req.body.name||'Игрок').trim().slice(0,80);
   const cls=String(req.body.class_name||'').trim().slice(0,20),game=String(req.body.game||''),score=Number(req.body.score);
   if(!/^[a-zA-Z0-9_.-]{2,80}$/.test(login)||!allowed.has(game)||!Number.isSafeInteger(score)||score<1||score>1000000)return send(res,400,{error:'Некорректный результат.'});
   await pool.query(`INSERT INTO fc_game_scores(login,game_key,player_name,class_name,score)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(login,game_key) DO UPDATE SET
    player_name=EXCLUDED.player_name,class_name=EXCLUDED.class_name,
    score=GREATEST(fc_game_scores.score,EXCLUDED.score),updated_at=NOW()`,[login,game,name,cls,score]);
   return send(res,200,{saved:true});
  }
  res.setHeader('Allow','GET, POST');return send(res,405,{error:'Method not allowed.'});
 }catch(e){console.error('Funkiton games API:',e.message);return send(res,500,{error:'Ошибка таблицы лидеров.'})}
};