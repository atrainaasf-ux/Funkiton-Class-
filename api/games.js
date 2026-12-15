const { Pool } = require('pg');

const pool = globalThis.__funkitonGamesPool || (globalThis.__funkitonGamesPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 8000
}));

const games = new Set(['math','ttt','c4','sea','chess','memory','2048','snake','mines','rps','react']);
const limits = globalThis.__funkitonGameRate || (globalThis.__funkitonGameRate = new Map());

function json(res, status, body) {
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.send(JSON.stringify(body));
}

module.exports = async function handler(req, res) {
  if (!process.env.DATABASE_URL) return json(res, 503, { error: 'База данных не настроена.' });
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fc_game_ratings (
        game_key VARCHAR(20) NOT NULL,
        visitor_id VARCHAR(80) NOT NULL,
        stars SMALLINT NOT NULL CHECK (stars BETWEEN 1 AND 5),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (game_key, visitor_id)
      )
    `);

    if (req.method === 'GET') {
      const game = String(req.query.game || '');
      const visitor = String(req.query.visitor || '');
      if (!games.has(game)) return json(res, 400, { error: 'Неизвестная игра.' });
      const result = await pool.query(
        'SELECT COUNT(*)::int AS count, COALESCE(AVG(stars),0)::float AS average, MAX(stars) FILTER (WHERE visitor_id=$2) AS mine FROM fc_game_ratings WHERE game_key=$1',
        [game, visitor]
      );
      return json(res, 200, result.rows[0] || { count: 0, average: 0, mine: null });
    }

    if (req.method === 'POST') {
      const game = String(req.body?.game || '');
      const visitor = String(req.body?.visitor || '');
      const stars = Number(req.body?.stars);
      if (!games.has(game) || !/^[a-zA-Z0-9-]{8,80}$/.test(visitor) || !Number.isInteger(stars) || stars < 1 || stars > 5) {
        return json(res, 400, { error: 'Проверь игру и оценку.' });
      }
      const ip = String(req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
      const now = Date.now();
      const prev = limits.get(ip);
      if (prev && prev.until > now && prev.count >= 30) return json(res, 429, { error: 'Слишком много оценок. Попробуй позже.' });
      if (!prev || prev.until <= now) limits.set(ip, { count: 1, until: now + 60000 });
      else prev.count++;
      if (limits.size > 3000) limits.clear();

      await pool.query(
        'INSERT INTO fc_game_ratings(game_key,visitor_id,stars) VALUES($1,$2,$3) ON CONFLICT(game_key,visitor_id) DO UPDATE SET stars=EXCLUDED.stars, updated_at=NOW()',
        [game, visitor, stars]
      );
      return json(res, 200, { saved: true });
    }

    res.setHeader('Allow', 'GET, POST');
    return json(res, 405, { error: 'Method not allowed.' });
  } catch (error) {
    console.error('Funkiton game ratings error:', error.message);
    return json(res, 500, { error: 'Не удалось обработать рейтинг.' });
  }
};
