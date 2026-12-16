// Transient BilimClass connector. Credentials and tokens are never stored or logged.
const crypto = require('node:crypto');

function send(res, status, body) {
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  return res.send(JSON.stringify(body));
}

async function upstream(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(18000) });
  const raw = await response.text();
  let data = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch (_) {}
  const message = typeof data.message === 'string' ? data.message :
    typeof data.error === 'string' ? data.error :
    typeof data.detail === 'string' ? data.detail : '';
  return { ok: response.ok, status: response.status, data, message: message.slice(0, 180) };
}

function getInfo(auth) {
  const root = auth && auth.data && typeof auth.data === 'object' ? auth.data : auth;
  const info = root.user_info || root.userInfo || {};
  return { root, info };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'Method not allowed' });
  }
  const login = typeof req.body?.login === 'string' ? req.body.login.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!login || !password || login.length > 120 || password.length > 200) {
    return send(res, 400, { error: 'Введи логин и пароль.' });
  }

  let stage = 'login';
  try {
    const deviceId = crypto.randomUUID();
    const base = 'https://api.bilimclass.kz';
    const common = {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Localization': 'ru',
      'X-Mathrix': deviceId,
      Origin: 'https://www.bilimclass.kz',
      Referer: 'https://www.bilimclass.kz/'
    };
    const now = new Date();
    const eduYear = now.getUTCMonth() >= 8 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    const loginResult = await upstream(base + '/api/v2/os/login', {
      method: 'POST',
      headers: common,
      body: JSON.stringify({ login, password })
    });
    if (!loginResult.ok) {
      const status = loginResult.status;
      return send(res, status === 401 || status === 403 ? 401 : 502, {
        error: status === 401 || status === 403
          ? 'BilimClass отклонил авторизацию.'
          : 'Сервер BilimClass не смог выполнить вход.',
        diagnostic: { stage, upstreamStatus: status, upstreamMessage: loginResult.message || null }
      });
    }

    const { root, info } = getInfo(loginResult.data);
    const token = root.access_token || root.accessToken || loginResult.data.access_token;
    const schoolId = info.school_id || info.schoolId || info.school?.schoolId || info.school?.id;
    const groupId = info.group?.id || info.group_id || info.groupId || info.studentInfo?.groupId;
    if (!token || !schoolId || !groupId) {
      return send(res, 502, {
        error: 'BilimClass ответил, но структура авторизации отличается от ожидаемой. Нужна дополнительная настройка.',
        diagnostic: {
          stage: 'login-response',
          upstreamStatus: loginResult.status,
          hasAccessToken: !!token,
          hasUserInfo: !!(root.user_info || root.userInfo),
          hasSchoolId: !!schoolId,
          hasGroupId: !!groupId,
          responseKeys: Object.keys(root || {}).slice(0, 20),
          userInfoKeys: Object.keys(info || {}).slice(0, 30)
        }
      });
    }

    stage = 'diary-weeks';
    const tokenHeaders = {
      ...common,
      Authorization: 'Bearer ' + token,
      'x-school-id': String(schoolId)
    };
    const years = info.school?.eduYears || info.school?.edu_years || [];
    const activeYear = years.find(x => x.isCurrent || x.is_current)?.eduYear || eduYear;
    const query = new URLSearchParams({ schoolId: String(schoolId), eduYear: String(activeYear) });
    const [weeksResult, periodsResult, yearResult] = await Promise.all([
      upstream(base + '/api/v4/os/clientoffice/diary/weeks?' + query, { headers: tokenHeaders }),
      upstream(base + '/api/v4/os/clientoffice/diary/periods?' + query, { headers: tokenHeaders }),
      upstream(base + '/api/v4/os/clientoffice/diary/year?' + query, { headers: tokenHeaders })
        .catch(() => ({ ok: false, status: 0, data: {} }))
    ]);
    if (!weeksResult.ok) {
      return send(res, 502, { error: 'Вход выполнен, но BilimClass не отдал список недель.', diagnostic: { stage, upstreamStatus: weeksResult.status } });
    }

    stage = 'diary';
    const weekDate = weeksResult.data?.data?.week || weeksResult.data?.week;
    let schedule = [];
    if (weekDate) {
      const params = new URLSearchParams({
        schoolId: String(schoolId),
        eduYear: String(activeYear),
        date: weekDate,
        groupId: String(groupId)
      });
      const diaryResult = await upstream(base + '/api/v4/os/clientoffice/diary?' + params, { headers: tokenHeaders });
      if (!diaryResult.ok) {
        return send(res, 502, { error: 'Авторизация успешна, но дневник не загрузился.', diagnostic: { stage, upstreamStatus: diaryResult.status } });
      }
      const diaryData = diaryResult.data?.data || diaryResult.data;
      const days = diaryData?.days || diaryData?.schedule || [];
      schedule = Array.isArray(days) ? days.map(day => ({
        ...day,
        subjects: Array.isArray(day.subjects) ? day.subjects :
          (Array.isArray(day.schedule) ? day.schedule : [])
      })) : [];
    }

    stage = 'marks';
    const periods = periodsResult.data?.data?.periods || periodsResult.data?.periods ||
      weeksResult.data?.data?.periods || weeksResult.data?.periods || [];
    const nowKz = new Date(Date.now() + 5 * 60 * 60 * 1000);
    const todayKz = Date.UTC(nowKz.getUTCFullYear(), nowKz.getUTCMonth(), nowKz.getUTCDate());
    const parseDate = value => {
      if (typeof value !== 'string' || !/^\d{2}\.\d{2}\.\d{4}$/.test(value)) return NaN;
      const [day, month, year] = value.split('.').map(Number);
      return Date.UTC(year, month - 1, day);
    };
    const period = periods.find(x => x.isCurrent) ||
      periods.find(x => todayKz >= parseDate(x.periodStart) && todayKz <= parseDate(x.periodEnd)) ||
      periods.filter(x => parseDate(x.periodStart) <= todayKz).slice(-1)[0] ||
      periods[periods.length - 1];
    let marks = [];
    const chatToken = info.chatToken || root.chatToken;
    const studentInfo = info.studentInfo || {};
    if (period && chatToken) {
      const periodNo = Number(period.period || 1);
      const params = new URLSearchParams({
        schoolId: String(schoolId), eduYear: String(activeYear),
        periodType: 'quarter', period: String(periodNo), groupId: String(groupId)
      });
      const subjectResult = await upstream(base + '/api/v4/os/clientoffice/diary/subjects?' + params, { headers: tokenHeaders })
        .catch(() => ({ ok: false, data: {} }));
      const subjectBySchedule = {};
      const subjectRows = subjectResult.data?.data || subjectResult.data || [];
      for (const subject of (Array.isArray(subjectRows) ? subjectRows : [])) {
        for (const lesson of (subject.schedules || [])) {
          if (lesson.uuid) subjectBySchedule[lesson.uuid] = { subject: subject.subjectName, date: lesson.date };
        }
      }
      const from = parseDate(period.periodStart);
      const to = parseDate(period.periodEnd);
      if (Number.isFinite(from) && Number.isFinite(to)) {
        const groupUuids = studentInfo.studentGroupUuids ||
          (studentInfo.studentGroupUuid ? [studentInfo.studentGroupUuid] : []);
        const all = {};
        for (const groupUuid of groupUuids.slice(0, 4)) {
          const p = new URLSearchParams({
            userId: String(info.userId || info.user_id || ''),
            studentGroupUuid: groupUuid,
            dateFrom: new Date(from).toISOString(),
            dateTo: new Date(to + 86399999).toISOString()
          });
          try {
            const journal = await upstream('https://journal-service.bilimclass.kz/diary/quarter?' + p, {
              headers: {
                Accept: 'application/json',
                Authorization: 'Bearer ' + chatToken,
                external: '1',
                Origin: 'https://www.bilimclass.kz',
                Referer: 'https://www.bilimclass.kz/'
              }
            });
            if (journal.ok) Object.assign(all, journal.data?.data || {});
          } catch (_) {}
        }
        marks = Object.entries(all).map(([uuid, score]) => {
          const f = score.formattedScore || {}, sor = score.sor || {}, soch = score.soch || {};
          const meta = subjectBySchedule[uuid] || {};
          return {
            subject: meta.subject || 'Предмет', date: meta.date || '',
            regular_mark: f.mark ?? null, regular_max: f.markMax ?? null,
            sor_mark: sor.mark ?? null, sor_max: sor.markMax ?? null,
            soch_mark: soch.mark ?? null, soch_max: soch.markMax ?? null
          };
        }).filter(x => x.regular_mark != null || x.sor_mark != null || x.soch_mark != null);
      }
    }

    const yearData = yearResult.data?.data || yearResult.data || {};
    const yearRows = (yearData.rows || []).map(row => ({
      subject: row.subjectName,
      quarter1: row.attestations?.quarter1 ?? null,
      quarter2: row.attestations?.quarter2 ?? null,
      quarter3: row.attestations?.quarter3 ?? null,
      quarter4: row.attestations?.quarter4 ?? null,
      year: row.yearScores?.yearScore ?? null
    }));
    const safeName = [info.surname, info.firstname, info.lastname].filter(Boolean).join(' ');
    return send(res, 200, {
      profile: { name: safeName || 'Ученик BilimClass', school: info.school?.name || '', group: info.group?.name || '', eduYear: activeYear },
      schedule, marks, yearGrades: yearRows, period: period?.period || null
    });
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return send(res, timeout ? 504 : 502, {
      error: timeout ? 'BilimClass отвечает слишком долго. Попробуй ещё раз.' : 'Не удалось загрузить данные BilimClass.',
      diagnostic: { stage, upstreamStatus: Number(error?.status) || null }
    });
  }
};
